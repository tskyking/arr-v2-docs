import { production } from '../workspace/production.js';
import { PGlite } from '@electric-sql/pglite';
import { Pool, type PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { productionDemoRunKind } from '../workspace/production-demo-adapter.js';
import { simulatedStationBreaks } from '../workspace/production-demo-break-timeline.js';
import { WorkspaceStore } from '../workspace/store.js';
import { productionConfig } from '../workspace/production-model.js';
import { productionFormSnapshot, reviseProductionShift, type ProductionShift } from '../workspace/production-shifts.js';
import * as scheduler from '../production-demo-scheduler.js';

const date = '2026-12-16';
const at = (hhmm: string) => `${date}T${hhmm}:00.000Z`;
const crew = {
  roster: [{ operatorId: 'person-1', productId: 'family-5' }],
  products: [{ productId: 'family-5', productRevision: 1, initialStage: productionConfig.stages[0],
    rates: Object.fromEntries(productionConfig.stages.map(stage => [stage, 20])) }],
};
const config = { database: { host: 'demo-db.example.test', port: 25060, name: 'fictional' },
  activatedAt: at('12:59'), managerId: 'manager', day: crew, swing: crew };
const env = (approval: unknown = config): NodeJS.ProcessEnv => ({
  ARR_PRODUCTION_DEMO_MODE: 'preview', ARR_PRODUCTION_DEMO_DATASET: 'approved_fictional_arr',
  ARR_PRODUCTION_DEMO_APPROVAL: JSON.stringify(approval),
  DATABASE_URL: 'postgresql://fixture:fixture@demo-db.example.test:25060/fictional?sslmode=require',
});

it('starts default-off and requires explicit mode, dataset, pinned remote PostgreSQL and complete approvals', () => {
  expect(scheduler.readProductionDemoConfig({ DATABASE_URL: 'invalid' })).toBeUndefined();
  expect(scheduler.readProductionDemoConfig({ ...env(), ARR_PRODUCTION_DEMO_MODE: 'off' })).toBeUndefined();
  for (const overrides of [
    { ARR_PRODUCTION_DEMO_MODE: 'true' }, { ARR_PRODUCTION_DEMO_DATASET: undefined }, { TSCHUTES_LOCAL: 'true' },
    { DATABASE_URL: undefined }, { DATABASE_URL: 'sqlite:///tmp/fixture' }, { DATABASE_SSL: 'false' },
    { DATABASE_URL: 'postgres://fixture:fixture@localhost/fictional' },
    { DATABASE_URL: 'postgres://fixture:fixture@demo-db.example.test:25061/fictional' },
    { DATABASE_URL: 'postgres://fixture:fixture@demo-db.example.test:25060/other' },
    { DATABASE_URL: `${env().DATABASE_URL}&host=localhost` },
  ]) expect(() => scheduler.readProductionDemoConfig({ ...env(), ...overrides })).toThrow('Invalid production demo scheduler configuration');
  expect(() => scheduler.readProductionDemoConfig({ ...env({ ...config, database: { ...config.database, port: 0 } }),
    DATABASE_URL: 'postgres://fixture:fixture@demo-db.example.test:0/fictional' })).toThrow('Invalid production demo scheduler configuration');
  for (const approval of [{...config, activatedAt: '2026-12-16'}, {...config, activatedAt: '+012026-12-16T12:59:00.000Z'},
    {...config, day: {}, swing: undefined},
    {...config, day: {...crew, products: [{...crew.products[0], rates: {}} ]}}, {...config, day: undefined, swing: undefined}]) {
    expect(() => scheduler.readProductionDemoConfig(env(approval))).toThrow('Invalid production demo scheduler configuration');
  }
  expect(scheduler.readProductionDemoConfig(env())?.mode).toBe('preview');
  expect(scheduler.readProductionDemoConfig({ ...env(), ARR_PRODUCTION_DEMO_MODE: 'apply' })?.mode).toBe('apply');
});

it.each([
  ['scheduler CA', { ARR_PRODUCTION_DEMO_DATABASE_CA: 'fixture scheduler PEM', TSCHUTES_DATABASE_CA: 'fixture shared PEM' }, 'fixture scheduler PEM'],
  ['shared fallback', { TSCHUTES_DATABASE_CA: 'fixture shared PEM' }, 'fixture shared PEM'],
  ['empty override', { ARR_PRODUCTION_DEMO_DATABASE_CA: '', TSCHUTES_DATABASE_CA: 'fixture shared PEM' }, 'fixture shared PEM'],
  ['default trust', {}, undefined],
])('keeps scheduler TLS verification strict with %s', async (_label, overrides, ca) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at('12:58')));
  let ssl: unknown;
  const probe = vi.spyOn(Pool.prototype, 'query').mockImplementation(async function (this: Pool) {
    ssl = this.options.ssl;
    return { rows: [] };
  });
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const handle = scheduler.startHostedProductionDemoScheduler({ ...env(), ...overrides });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(ssl).toEqual(ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true });
    expect(info.mock.calls[0]).toEqual(['[production-demo] database_verified']);
  } finally {
    await handle?.stop();
    info.mockRestore();
    probe.mockRestore();
    vi.useRealTimers();
  }
});

it('requires and propagates a stable manager ID before the first write', async () => fixture(async store => {
  expect(() => scheduler.readProductionDemoConfig(env({ ...config, managerId: undefined }))).toThrow();
  const parsed = scheduler.readProductionDemoConfig({ ...env({ ...config, managerId: 'different-manager' }), ARR_PRODUCTION_DEMO_MODE: 'apply' })!;
  const schedule = scheduler.createProductionDemoSchedule(store, parsed, () => new Date(at('13:00')));
  expect(await schedule.tick()).toMatchObject([{ result: { status: 'scope_unavailable', opened: 0 } }]);
  expect(await store.transaction(tx => tx.list(productionDemoRunKind))).toEqual([]);
}));

const ten = Array.from({ length: 10 }, (_, i) => ({ operatorId: `person-${i + 1}`, productId: 'family-5' }));

const socket = process.env.ARR_DEMO_TEST_PG_SOCKET;
if (socket && !socket.startsWith(`${process.env.TMPDIR?.replace(/\/$/, '')}/arrpg.`)) throw new Error('Use a disposable socket under TMPDIR.');

async function fixture(run: (store: WorkspaceStore) => Promise<void>) {
  const db = socket ? undefined : new PGlite();
  const query = async (text: string, args?: unknown[]) => {
    if (text.includes('CREATE TABLE')) { await db!.exec(text); return { rows: [] }; }
    return db!.query(text, args);
  };
  const pool = socket ? new Pool({ host: socket, database: 'arr_demo_scheduler_test', port: 5432 }) : undefined;
  const store = new WorkspaceStore(pool ?? ({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool));
  try {
    if (pool) await pool.query('DROP TABLE IF EXISTS tschutes_v2_documents, tschutes_v2_lock CASCADE');
    await store.transaction(async tx => {
      await tx.put('user', 'manager', { id: 'manager', username: 'tim-mgr', role: 'manager', active: true, forms: ['arr'] });
      await tx.put('production-settings', 'main', { teams: ['A'], crewAssignments: Object.fromEntries(ten.map(({ operatorId }) => [operatorId, { team: 'A', managerId: 'manager' }])) });
      for (const { operatorId } of ten) await tx.put('production-operator', operatorId, { id: operatorId, username: operatorId, active: true, role: 'operator' });
      await tx.put('production-product', 'family-5', { id: 'family-5', name: 'Fixture product', active: true, revision: 1 });
    });
    await run(store);
  } finally { await pool?.end(); await db?.close(); }
}

it.skipIf(!socket)('two overlapping native PostgreSQL replica ticks claim only one durable opening', async () => fixture(async store => {
  const parsed = scheduler.readProductionDemoConfig({ ...env(), ARR_PRODUCTION_DEMO_MODE: 'apply' })!;
  const clock = () => new Date(at('13:00'));
  const a = scheduler.createProductionDemoSchedule(store, parsed, clock);
  const b = scheduler.createProductionDemoSchedule(store, parsed, clock);
  const [[first], [second]] = await Promise.all([a.tick(), b.tick()]);
  expect([first.result.opened, second.result.opened].sort()).toEqual([0, 1]);
  expect(await store.transaction(tx => tx.list(productionDemoRunKind))).toHaveLength(1);
  expect(await store.transaction(tx => tx.list('production-shift'))).toHaveLength(1);
}));

it.skipIf(!socket)('overlapping apply ticks on warm PostgreSQL connections fail closed when the workspace lock disappears', async () => fixture(async store => {
  const { pool } = store;
  const replica = new WorkspaceStore(pool);
  await replica.init();
  const firstClient = await pool.connect();
  try {
    (await pool.connect()).release(); // Warm a second connection before removing the lock row.
  } finally { firstClient.release(); }
  const documents = async () => (await pool.query('SELECT kind,id,data,created_at FROM tschutes_v2_documents ORDER BY kind,id')).rows;
  const before = await documents();
  expect(before.some(row => row.kind === 'production-shift' || row.kind === productionDemoRunKind)).toBe(false);
  expect((await pool.query('DELETE FROM tschutes_v2_lock WHERE id=1')).rowCount).toBe(1);

  const parsed = scheduler.readProductionDemoConfig({ ...env(), ARR_PRODUCTION_DEMO_MODE: 'apply' })!;
  const clock = () => new Date(at('13:00'));
  const results = await Promise.allSettled([store, replica].map(workspace => scheduler.createProductionDemoSchedule(workspace, parsed, clock).tick()));
  for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { message: 'Workspace unavailable' } });
  expect(await documents()).toEqual(before);
  expect((await pool.query('SELECT id FROM tschutes_v2_lock')).rows).toEqual([]);
}));

it('services only forward eligible shifts, including rotation, refresher, and Friday Swing close on Saturday', async () => fixture(async store => {
  let time = '2026-12-18T22:59:59.000Z';
  const clock = () => new Date(time);
  const approval = { ...config, swing: { ...crew, roster: ten }, activatedAt: '2026-12-18T22:59:59.000Z' };
  const configuration = scheduler.readProductionDemoConfig(env(approval))!;
  const preview = scheduler.createProductionDemoSchedule(store, configuration, clock);
  const schedule = scheduler.createProductionDemoSchedule(store, { ...configuration, mode: 'apply' }, clock);
  const ledger = () => store.transaction(tx => tx.list(productionDemoRunKind));
  expect(await schedule.tick()).toEqual([]);
  time = '2026-12-18T23:00:00.000Z';
  expect(await preview.tick()).toMatchObject([{ workDate: '2026-12-18', shift: 'swing', result: { opened: 10 } }]);
  expect(await ledger()).toEqual([]);
  expect(await schedule.tick()).toMatchObject([{ result: { opened: 10 } }]);
  time = '2026-12-19T02:00:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { rotated: 10 } }]);
  time = '2026-12-19T02:30:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { trainingStarted: 1 } }]);
  time = '2026-12-19T03:00:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { trainingCompleted: 1 } }]);
  time = '2026-12-19T10:01:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ workDate: '2026-12-18', shift: 'swing', result: { closed: 10 } }]);
  time = '2026-12-19T10:15:00.001Z';
  expect(await schedule.tick()).toEqual([]);
  expect(await ledger()).toHaveLength(1);
}));

it('runs only the approved crews on Saturday and Sunday and closes Sunday Swing at 02:00 Monday', async () => fixture(async store => {
  const calendar = { scheduleDays: 'seven-day' } as const;
  const swingCrew = { ...crew, roster: ten.slice(1, 2) };
  const approved = { ...config, ...calendar, swing: swingCrew, activatedAt: '2026-12-19T13:00:00.000Z' };
  expect(() => scheduler.readProductionDemoConfig(env({ ...approved, scheduleDays: 'daily' }))).toThrow();
  expect(() => scheduler.readProductionDemoConfig(env({ ...approved, scheduleDays: null }))).toThrow();
  expect(scheduler.readProductionDemoConfig(env({ ...config, scheduleDays: 'weekdays' }))).toBeDefined();
  const parsed = scheduler.readProductionDemoConfig(env(approved))!;
  let time = '2026-12-19T12:59:59.999Z';
  const clock = () => new Date(time);
  const preview = scheduler.createProductionDemoSchedule(store, parsed, clock);
  const makeApply = () => scheduler.createProductionDemoSchedule(store, { ...parsed, mode: 'apply' }, clock);
  const apply = makeApply();
  const snapshot = () => store.readOnlyTransaction(async tx => ({
    ledgers: await tx.list(productionDemoRunKind), rows: await tx.list<ProductionShift>('production-shift'),
  }));
  expect(await apply.tick()).toEqual([]);
  time = '2026-12-19T13:00:00.000Z';
  const weekdays = scheduler.readProductionDemoConfig(env(config))!;
  expect(await scheduler.createProductionDemoSchedule(store, weekdays, clock).tick()).toEqual([]);
  expect(await preview.tick()).toMatchObject([{ workDate: '2026-12-19', shift: 'day', result: { opened: 1 } }]);
  expect(await snapshot()).toEqual({ ledgers: [], rows: [] });

  for (const [date, next] of [['2026-12-19', '2026-12-20'], ['2026-12-20', '2026-12-21']]) {
    time = `${date}T13:00:00.000Z`;
    expect(await apply.tick()).toMatchObject([{ workDate: date, shift: 'day', result: { opened: 1 } }]);
    time = `${date}T23:00:00.000Z`;
    expect(await apply.tick()).toMatchObject([
      { workDate: date, shift: 'day', result: { opened: 0 } },
      { workDate: date, shift: 'swing', result: { opened: 1 } },
    ]);
    time = `${date}T23:30:00.000Z`;
    expect((await apply.tick())[0]).toMatchObject({ workDate: date, shift: 'day', result: { closed: 1 } });
    time = `${next}T09:59:59.999Z`;
    expect(await apply.tick()).toMatchObject([{ workDate: date, shift: 'swing', result: { closed: 0 } }]);
    time = `${next}T10:00:00.000Z`;
    const before = await snapshot();
    expect(await preview.tick()).toMatchObject([{ workDate: date, shift: 'swing', result: { closed: 1 } }]);
    expect(await snapshot()).toEqual(before);
    expect(await makeApply().tick()).toMatchObject([{ workDate: date, shift: 'swing', result: { closed: 1 } }]);
    expect(await apply.tick()).toMatchObject([{ workDate: date, shift: 'swing', result: { closed: 0 } }]);
    const row = (await snapshot()).rows.find(row => row.workDate === date && row.shift === 'swing')!;
    expect(row).toMatchObject({ operator: 'person-2', status: 'closed' });
    expect(row.segments.at(-1)?.end).toBe(time);
    expect(await store.readOnlyTransaction(tx => simulatedStationBreaks(tx, row, Date.parse(time)))).not.toEqual([]);
    time = `${next}T10:15:00.001Z`;
    expect(await apply.tick()).toEqual([]);
  }
  const state = await snapshot();
  expect(state.ledgers).toHaveLength(4);
  expect(state.rows.map(row => [row.workDate, row.shift, row.operator, row.status]).sort()).toEqual([
    ['2026-12-19', 'day', 'person-1', 'closed'], ['2026-12-19', 'swing', 'person-2', 'closed'],
    ['2026-12-20', 'day', 'person-1', 'closed'], ['2026-12-20', 'swing', 'person-2', 'closed'],
  ]);
}));

it('does not backfill a pre-activation Saturday or a missed Sunday opening in seven-day mode', async () => fixture(async store => {
  const approved = { ...config, scheduleDays: 'seven-day', swing: undefined, activatedAt: '2026-12-19T13:01:00.000Z' };
  const parsed = scheduler.readProductionDemoConfig({ ...env(approved), ARR_PRODUCTION_DEMO_MODE: 'apply' })!;
  let time = '2026-12-19T13:02:00.000Z'; // Inside ordinary grace, but the scheduled start predates approval.
  const schedule = scheduler.createProductionDemoSchedule(store, parsed, () => new Date(time));
  expect(await schedule.tick()).toEqual([]);
  time = '2026-12-20T13:05:00.001Z';
  expect(await schedule.tick()).toMatchObject([{ workDate: '2026-12-20', shift: 'day', result: { status: 'missed_open', opened: 0 } }]);
  time = '2026-12-20T23:00:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ workDate: '2026-12-20', shift: 'day', result: { status: 'missed_open', opened: 0 } }]);
  time = '2026-12-21T10:00:00.000Z';
  expect(await schedule.tick()).toEqual([]);
  await store.readOnlyTransaction(async tx => {
    expect(await tx.list(productionDemoRunKind)).toEqual([]);
    expect(await tx.list('production-shift')).toEqual([]);
  });
}));

const weekendApproval = {
  database: config.database, scope: 'approved_fictional_arr_weekend_2026_12_19_20', managerId: config.managerId,
  deadline: '2026-12-21T10:15:00.000Z',
  targets: ['2026-12-19', '2026-12-20'].flatMap(workDate => (['day', 'swing'] as const).map((shift, i) => ({
    workDate, shift, ...crew, roster: ten.slice(i, i + 1),
  }))),
};
const weekendEnv = (approval: unknown = weekendApproval, mode = 'preview') => ({
  ...env({ ...config, scheduleDays: 'seven-day', swing: { ...crew, roster: ten.slice(1, 2) } }), ARR_PRODUCTION_DEMO_MODE: 'apply',
  ARR_PRODUCTION_DEMO_WEEKEND_MODE: mode, ARR_PRODUCTION_DEMO_WEEKEND_APPROVAL: JSON.stringify(approval),
});

it('parses independent weekend preview with forward apply and rejects malformed pins independently', () => {
  expect(scheduler.readProductionDemoConfig(weekendEnv())?.mode).toBe('apply');
  expect(scheduler.readProductionDemoWeekendConfig(weekendEnv())).toMatchObject({ mode: 'preview', approval: { deadline: weekendApproval.deadline } });
  expect(scheduler.readProductionDemoWeekendConfig({ ...weekendEnv(), ARR_PRODUCTION_DEMO_MODE: 'off' })).toBeDefined();
  expect(scheduler.readProductionDemoWeekendConfig({ ...weekendEnv(), ARR_PRODUCTION_DEMO_WEEKEND_MODE: 'off' })).toBeUndefined();
  for (const approval of [
    { ...weekendApproval, database: { ...config.database, name: 'other' } },
    { ...weekendApproval, managerId: undefined },
    { ...weekendApproval, deadline: '2026-12-21T10:15:00.001Z' },
    { ...weekendApproval, targets: weekendApproval.targets.slice(1) },
    { ...weekendApproval, targets: [{ ...weekendApproval.targets[0], workDate: '2026-12-21' }, ...weekendApproval.targets.slice(1)] },
    { ...weekendApproval, targets: [{ ...weekendApproval.targets[0], products: [{ ...crew.products[0], rates: {} }] }, ...weekendApproval.targets.slice(1)] },
  ]) {
    expect(() => scheduler.readProductionDemoWeekendConfig(weekendEnv(approval))).toThrow('Invalid production demo scheduler configuration');
    expect(scheduler.readProductionDemoConfig(weekendEnv(approval))?.mode).toBe('apply');
  }
});

it('runs independent weekend preview read-only, then applies and retries without affecting Monday', async () => fixture(async store => {
  let time = '2026-12-20T18:24:00.000Z';
  const clock = () => new Date(time);
  const forwardConfig = scheduler.readProductionDemoConfig(weekendEnv())!;
  const previewConfig = scheduler.readProductionDemoWeekendConfig(weekendEnv())!;
  const applyConfig = scheduler.readProductionDemoWeekendConfig(weekendEnv(weekendApproval, 'apply'))!;
  const preview = scheduler.createProductionDemoWeekendSchedule(store, previewConfig, clock);
  const apply = scheduler.createProductionDemoWeekendSchedule(store, applyConfig, clock);
  const forward = scheduler.createProductionDemoSchedule(store, forwardConfig, clock, applyConfig);
  const rows = () => store.readOnlyTransaction(async tx => (await tx.entries('production-shift')) as { data: ProductionShift }[]);
  expect(await preview.tick()).toMatchObject({ status: 'ok', opened: 3, closed: 2 });
  expect(await rows()).toEqual([]);
  expect(await apply.tick()).toMatchObject({ status: 'ok', opened: 3, closed: 2 });
  const initial = await rows();
  expect(await apply.tick()).toMatchObject({ status: 'ok', opened: 0, closed: 0 });
  expect(await rows()).toEqual(initial);
  time = '2026-12-20T23:00:00.000Z';
  expect(await forward.tick()).toMatchObject([
    { result: { status: 'approval_changed', opened: 0 } }, { result: { status: 'weekend_reserved', opened: 0 } },
  ]);
  expect(await apply.tick()).toMatchObject({ status: 'ok', opened: 1 });
  time = '2026-12-20T23:30:00.000Z';
  expect(await apply.tick()).toMatchObject({ status: 'ok', closed: 1 });
  time = '2026-12-21T10:00:00.000Z';
  expect(await apply.tick()).toMatchObject({ status: 'ok', closed: 1 });
  time = '2026-12-21T13:00:00.000Z';
  expect(await apply.tick()).toMatchObject({ status: 'outside_approval' });
  expect(await forward.tick()).toMatchObject([{ workDate: '2026-12-21', shift: 'day', result: { status: 'ok', opened: 1 } }]);
  expect((await rows()).map(({ data }) => [data.workDate, data.shift, data.status]).sort()).toEqual([
    ['2026-12-19', 'day', 'closed'], ['2026-12-19', 'swing', 'closed'],
    ['2026-12-20', 'day', 'closed'], ['2026-12-20', 'swing', 'closed'], ['2026-12-21', 'day', 'in_progress'],
  ]);
}));

it('only reserves new forward openings during weekend apply and does not strand a forward-owned shift', async () => fixture(async store => {
  let time = '2026-12-20T13:00:00.000Z';
  const clock = () => new Date(time);
  const parsed = scheduler.readProductionDemoConfig(weekendEnv())!;
  const previewConfig = scheduler.readProductionDemoWeekendConfig(weekendEnv())!;
  const applyConfig = scheduler.readProductionDemoWeekendConfig(weekendEnv(weekendApproval, 'apply'))!;
  expect(await scheduler.createProductionDemoSchedule(store, parsed, clock, applyConfig).tick()).toMatchObject([{ result: { opened: 1 } }]);
  time = '2026-12-20T18:24:00.000Z';
  expect(await scheduler.createProductionDemoWeekendSchedule(store, previewConfig, clock).tick()).toMatchObject({ status: 'manual_conflict' });
  time = '2026-12-20T23:00:00.000Z';
  expect((await scheduler.createProductionDemoSchedule(store, parsed, clock, previewConfig).tick()).at(-1))
    .toMatchObject({ shift: 'swing', result: { opened: 1 } });
  time = '2026-12-20T23:30:00.000Z';
  expect((await scheduler.createProductionDemoSchedule(store, parsed, clock, applyConfig).tick())[0])
    .toMatchObject({ shift: 'day', result: { closed: 1 } });
}));

it('keeps the real hosted forward loop running if the independent weekend connection fails', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T18:24:00.000Z'));
  const query = vi.spyOn(Pool.prototype, 'query').mockImplementation(async function (this: Pool) {
    if (this.options.application_name === 'arr-production-demo-weekend') throw Object.assign(new Error('private fixture failure'), { code: 'ECONNREFUSED' });
    return { rows: [] };
  });
  const close = vi.spyOn(Pool.prototype, 'end');
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const handle = scheduler.startHostedProductionDemoScheduler({ ...weekendEnv(),
    ARR_PRODUCTION_DEMO_APPROVAL: JSON.stringify({ ...config, activatedAt: '2026-12-21T13:00:00.000Z' }),
  });
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(info.mock.calls).toEqual([['[production-demo] database_verified']]);
    expect(warn.mock.calls).toEqual(Array(2).fill(['[production-demo-weekend] tick_failed database_network']));
    expect(query.mock.calls).toHaveLength(3);
  } finally {
    await handle?.stop();
    const closedPools = close.mock.calls.length;
    vi.restoreAllMocks();
    vi.useRealTimers();
    expect(closedPools).toBe(2);
  }
});

it('never opens a PostgreSQL connection while off and fails closed on an unreachable binding', async () => {
  vi.useFakeTimers();
  const probe = vi.spyOn(Pool.prototype, 'query').mockRejectedValue(new Error('do not log a database URL'));
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let handle: { stop(): Promise<void> } | undefined;
  try {
    expect(scheduler.startHostedProductionDemoScheduler({ ...env(), ARR_PRODUCTION_DEMO_MODE: 'off' })).toBeUndefined();
    expect(scheduler.startHostedProductionDemoScheduler({ ...env(), DATABASE_URL: undefined })).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    handle = scheduler.startHostedProductionDemoScheduler(env());
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([['[production-demo] disabled: invalid configuration'], ['[production-demo] tick_failed database_connection']]);
  } finally {
    await handle?.stop();
    log.mockRestore();
    probe.mockRestore();
    vi.useRealTimers();
  }
});

const privateFailure = (code?: string) => Object.assign(new Error('fixture private password, host and record ID'), {
  code, detail: 'fixture private SQL detail', table: 'fixture private table',
  cause: new Error('fixture private CA'),
});

it.each([
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'database_tls'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'database_tls'],
  ['ECONNREFUSED', 'database_network'],
  ['ENOTFOUND', 'database_network'],
  ['28P01', 'database_auth'],
  ['constructor', 'database_connection'],
  ['fixture private code', 'database_connection'],
])('logs only the fixed startup category for %s', async (code, category) => {
  await expectStartupFailure(async () => { throw privateFailure(code); }, category);
});

const validWorkspaceRow = { name: config.database.name, has_documents: true, has_transaction_timeout: true };

it.each([
  { probe: 'failed SQL', rows: undefined, category: 'workspace_check' },
  { probe: 'missing lock row', rows: [], category: 'workspace_unavailable' },
  { probe: 'missing documents table', rows: [{ ...validWorkspaceRow, has_documents: false }], category: 'workspace_unavailable' },
  { probe: 'unexpected database', rows: [{ ...validWorkspaceRow, name: 'fixture private database' }], category: 'workspace_unavailable' },
  { probe: 'session setup failure', rows: [validWorkspaceRow], category: 'database_session_setup' },
])('logs only the fixed startup category for $probe', async ({ rows, category }) => {
  const query = vi.fn().mockRejectedValue(privateFailure('42501'));
  if (rows) query.mockResolvedValueOnce({ rows });
  await expectStartupFailure(async function (this: Pool) {
    await this.options.onConnect!({ query } as unknown as PoolClient);
  }, category);
  expect(query).toHaveBeenCalledTimes(category === 'database_session_setup' ? 2 : 1);
});

async function expectStartupFailure(probe: (this: Pool) => Promise<never | void>, category: string) {
  vi.useFakeTimers();
  const query = vi.spyOn(Pool.prototype, 'query').mockImplementation(probe);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const handle = scheduler.startHostedProductionDemoScheduler(env());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(warn.mock.calls).toEqual([[`[production-demo] tick_failed ${category}`]]);
    expect(info).not.toHaveBeenCalled();
  } finally {
    await handle?.stop();
    query.mockRestore();
    warn.mockRestore();
    info.mockRestore();
    vi.useRealTimers();
  }
}

it('does not overlap ticks, backs off failures without logging details, and stops dispatching', async () => {
  vi.useFakeTimers();
  let finish: undefined | (() => void);
  let calls = 0;
  const logs: string[] = [];
  const loop = scheduler.startProductionDemoLoop(async () => {
    if (++calls === 1) await new Promise<void>(resolve => { finish = resolve; });
    else throw new Error('do not log person-1 or a credential');
  }, message => logs.push(message));
  try {
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toBe(1);
    expect(logs).toEqual(['tick_timed_out']);
    finish!();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(logs).toEqual(['tick_timed_out', 'tick_failed']);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
  } finally {
    finish?.();
    await loop.stop();
    await vi.advanceTimersByTimeAsync(240_000);
    vi.useRealTimers();
  }
  expect(calls).toBe(3);
});

it('uses only exact pinned startup records and never replays the exception outside that Day window', async () => fixture(async store => {
  const stale = { id: 'stale-id', operator: 'person-1', username: 'person-1', shift: 'day', workDate: '2026-12-15',
    revision: 1, status: 'in_progress', team: 'A', updatedAt: '2026-12-15T13:00:00.000Z', data: {}, history: [],
    segments: [{ id: 'stale-segment', kind: 'production', start: '2026-12-15T13:00:00.000Z', end: null }] };
  await store.transaction(tx => tx.put('production-shift', stale.id, stale));
  const configuration = { ...config, swing: undefined, activatedAt: at('18:00'),
    catchUp: { workDate: date, shift: 'day', deadline: at('18:03'), close: [{ id: stale.id, revision: stale.revision,
      segmentId: stale.segments[0].id, operatorId: stale.operator, workDate: stale.workDate, shift: 'day' as const }] } };
  for (const catchUp of [{ ...configuration.catchUp, close: [] }, { ...configuration.catchUp, shift: 'swing' },
    { ...configuration.catchUp, workDate: '2026-12-17' }, { ...configuration.catchUp, close: [{ id: stale.id }] },
    { ...configuration.catchUp, deadline: undefined }, { ...configuration.catchUp, deadline: at('18:06') },
    { ...configuration.catchUp, close: [{ ...configuration.catchUp.close[0], workDate: '2026-12-01' }] }]) {
    expect(() => scheduler.readProductionDemoConfig(env({ ...configuration, catchUp }))).toThrow();
  }
  let time = at('18:04');
  const clock = () => new Date(time);
  const parsed = scheduler.readProductionDemoConfig({ ...env(configuration), ARR_PRODUCTION_DEMO_MODE: 'apply' })!;
  const schedule = scheduler.createProductionDemoSchedule(store, parsed, clock);
  expect(await schedule.tick()).toMatchObject([{ result: { status: 'missed_open', startupClosed: 0 } }]);
  expect(await store.transaction(tx => tx.get('production-shift', stale.id))).toEqual(stale);
  time = at('18:01');
  const wrongRecord = { ...parsed, catchUp: { ...parsed.catchUp!, close: [{ ...parsed.catchUp!.close[0], id: 'other-id' }] } };
  expect(await scheduler.createProductionDemoSchedule(store, wrongRecord, clock).tick()).toMatchObject([{ result: { status: 'startup_conflict' } }]);
  expect(await schedule.tick()).toMatchObject([{ result: { startupClosed: 1, opened: 1 } }]);
  expect(await scheduler.createProductionDemoSchedule(store, parsed, clock).tick()).toMatchObject([{ result: { startupClosed: 0, opened: 0 } }]);
  time = at('23:30');
  expect(await schedule.tick()).toMatchObject([{ result: { closed: 1, startupClosed: 0 } }]);
  time = '2026-12-17T13:00:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { startupClosed: 0, opened: 1 } }]);
}));

const handoffDate = '2026-12-17';
const handoffAt = (hhmm: string) => `${handoffDate}T${hhmm}:00.000Z`;
const handoffRoster = Array.from({ length: 20 }, (_, i) => ({ operatorId: `person-${i + 1}`, productId: 'family-5' }));
const handoffRows = () => handoffRoster.map(({ operatorId, productId }, i) => {
  const stage = productionConfig.stages[i % productionConfig.stages.length];
  const row: ProductionShift = { id: `shift-fixture-${i}`, operator: operatorId, username: operatorId, team: 'A',
    workDate: handoffDate, shift: 'day', status: 'in_progress', revision: 0, createdAt: handoffAt('14:00'),
    updatedAt: handoffAt('14:00'), readiness: null, data: {}, shares: {}, history: [], formSnapshot: productionFormSnapshot(undefined),
    segments: [{ id: `segment-fixture-${i}`, kind: 'production', start: handoffAt('13:00'), end: null,
      stage, station: stage, product: 'Fixture product', productId, reportedMoves: null }] };
  reviseProductionShift(row, 'start', null, 'Fixture supervisor opened Day.',
    { by: 'tim-mgr', actorId: 'manager', role: 'manager', at: handoffAt('14:00') });
  return row;
});
const handoffApproval = { ...config, day: { ...crew, roster: handoffRoster }, activatedAt: handoffAt('14:01'),
  swing: { ...crew, roster: [{ operatorId: 'person-21', productId: 'family-5' }] },
  handoff: { workDate: handoffDate, shift: 'day', deadline: handoffAt('15:55'),
    records: handoffRows().map(row => ({ id: row.id, revision: row.revision, operatorId: row.operator,
      segmentId: row.segments[0].id, productId: row.segments[0].productId!, stage: row.segments[0].stage })) } };

async function seedHandoff(store: WorkspaceStore) {
  const rows = handoffRows();
  await store.transaction(async tx => {
    await tx.put('production-settings', 'main', { teams: ['A'], crewAssignments: Object.fromEntries([...handoffRoster, ...handoffApproval.swing.roster].map(({ operatorId }) =>
      [operatorId, { team: 'A', managerId: 'manager' }])) });
    await tx.put('production-operator', 'person-21', { id: 'person-21', username: 'person-21', active: true, role: 'operator' });
    for (const row of rows) {
      await tx.put('production-operator', row.operator, { id: row.operator, username: row.username, active: true, role: 'operator' });
      await tx.put('production-shift', row.id, row);
    }
  });
  return rows;
}

it('previews the pinned Day handoff read-only, claims only the ledger, and services the existing rows', async () => fixture(async store => {
  const rows = await seedHandoff(store);
  const shifts = () => store.readOnlyTransaction(tx => tx.getMany<ProductionShift>('production-shift', rows.map(row => row.id)));
  const ledger = () => store.readOnlyTransaction(tx => tx.list(productionDemoRunKind));
  const before = await shifts();
  let time = handoffAt('14:02');
  const parsed = scheduler.readProductionDemoConfig(env(handoffApproval))!;
  const preview = scheduler.createProductionDemoSchedule(store, parsed, () => new Date(time));
  const apply = scheduler.createProductionDemoSchedule(store, { ...parsed, mode: 'apply' }, () => new Date(time));
  expect(await preview.tick()).toMatchObject([{ result: { adopted: 20, opened: 0, conflicts: 0 } }]);
  expect(await ledger()).toEqual([]);
  expect(await shifts()).toEqual(before);
  expect(await apply.tick()).toMatchObject([{ result: { adopted: 20, opened: 0, rotated: 0 } }]);
  expect(await shifts()).toEqual(before);
  expect(await ledger()).toHaveLength(1);
  expect(await apply.tick()).toMatchObject([{ result: { opened: 0, rotated: 0 } }]);
  time = handoffAt('16:00');
  expect(await apply.tick()).toMatchObject([{ result: { rotated: 20 } }]);
  const after = await shifts();
  expect([...after.values()].every(row => row.history[1].role === 'service' && row.segments[0].countSource === 'simulated')).toBe(true);
  for (const [id, row] of after) expect(row.history[0]).toEqual(before.get(id)?.history[0]);
  time = handoffAt('16:30');
  expect(await apply.tick()).toMatchObject([{ result: { trainingStarted: 2 } }]);
  time = handoffAt('17:00');
  expect(await apply.tick()).toMatchObject([{ result: { trainingCompleted: 2 } }]);
  time = handoffAt('23:00');
  expect((await apply.tick()).find(entry => entry.shift === 'swing')).toMatchObject({ result: { opened: 1 } });
  time = handoffAt('23:30');
  expect((await apply.tick()).find(entry => entry.shift === 'day')).toMatchObject({ result: { closed: 20 } });
  time = '2026-12-18T13:00:00.000Z';
  expect(await apply.tick()).toMatchObject([{ workDate: '2026-12-18', shift: 'day', result: { opened: 20 } }]);
}));

it('rejects handoff approvals outside the exact scope or without complete unique pins', () => {
  const handoff = handoffApproval.handoff, [first, second] = handoff.records;
  expect(() => scheduler.readProductionDemoConfig(env({ ...handoffApproval, activatedAt: handoffAt('13:00') })))
    .toThrow('Invalid production demo scheduler configuration');
  for (const patch of [{ workDate: '2026-12-18' }, { shift: 'swing' }, { deadline: handoffAt('16:00') },
    { deadline: handoffAt('14:00') }, { records: [] }, { records: handoff.records.slice(1) },
    ...[{ id: second.id }, { segmentId: second.segmentId }, { operatorId: second.operatorId }, { id: '' }, { revision: 2 },
      { productId: 'another-product' }, { stage: 'unapproved' }, { unrecognized: true }]
      .map(pin => ({ records: [{ ...first, ...pin }, ...handoff.records.slice(1)] }))]) {
    expect(() => scheduler.readProductionDemoConfig(env({ ...handoffApproval, handoff: { ...handoff, ...patch } })))
      .toThrow('Invalid production demo scheduler configuration');
  }
});

it('rechecks handoff pins, conflicts, guards, and deadline before any write', async () => fixture(async store => {
  const [row] = await seedHandoff(store);
  const parsed = scheduler.readProductionDemoConfig(env(handoffApproval))!;
  const preview = scheduler.createProductionDemoSchedule(store, parsed, () => new Date(handoffAt('14:02')));
  const config = { ...parsed, mode: 'apply' as const };
  const apply = scheduler.createProductionDemoSchedule(store, config, () => new Date(handoffAt('14:02')));
  const put = (changed: ProductionShift) => store.transaction(tx => tx.put('production-shift', row.id, changed));
  const blocked = async (status: string, schedule = apply) => {
    const original = await store.readOnlyTransaction(tx => tx.entries('production-shift'));
    expect(await schedule.tick()).toMatchObject([{ result: { status, opened: 0 } }]);
    expect(await store.readOnlyTransaction(tx => tx.list(productionDemoRunKind))).toEqual([]);
    expect(await store.readOnlyTransaction(tx => tx.entries('production-shift'))).toEqual(original);
  };
  expect(await preview.tick()).toMatchObject([{ result: { adopted: 20 } }]);
  for (const change of [
    { revision: 2 }, { id: 'not-the-storage-key' }, { operator: 'person-30' }, { status: 'closed' as const },
    ...[{ id: 'different-segment' }, { start: handoffAt('13:01') }, { end: handoffAt('14:01') }]
      .map(segment => ({ segments: [{ ...row.segments[0], ...segment }] })),
    { segments: [...row.segments, { ...row.segments[0], id: 'second-open-segment' }] },
    ...[{ actorId: 'another-manager' }, { role: 'service' }, { action: 'late-start' }, { after: null }]
      .map(audit => ({ history: [{ ...row.history[0], ...audit }] })),
  ]) {
    await put({ ...row, ...change });
    await blocked('handoff_conflict');
  }
  await put(row);
  const competitor = 'competing-record';
  for (const other of [{ ...row, id: competitor, workDate: '2026-12-16' },
    { ...row, id: competitor, shift: 'swing', status: 'closed', segments: [{ ...row.segments[0], end: handoffAt('14:01') }] },
    { ...row, workDate: '2026-12-01', operator: 'person-30', status: 'closed', segments: [] }]) {
    await store.transaction(tx => tx.put('production-shift', competitor, other));
    await blocked('handoff_conflict');
  }
  await store.transaction(tx => tx.remove('production-shift', competitor));
  await store.transaction(tx => tx.put('production-shift-test-c-bulk-lock', 'fixture-lock',
    { expiresAt: handoffAt('14:03'), advances: [{ id: row.id }] }));
  await blocked('preview_locked');
  await store.transaction(tx => tx.remove('production-shift-test-c-bulk-lock', 'fixture-lock'));
  await store.transaction(tx => tx.put('production-shift-quick-exclusion', 'fixture-exclusion',
    { workDate: handoffDate, shift: 'day', items: [{ operator: row.operator }] }));
  await blocked('handoff_conflict');
  await store.transaction(tx => tx.remove('production-shift-quick-exclusion', 'fixture-exclusion'));
  let reads = 0;
  await blocked('handoff_expired', scheduler.createProductionDemoSchedule(store, config,
    () => new Date(++reads < 3 ? handoffAt('15:55') : handoffAt('15:56'))));
}));

it.skipIf(!socket)('serializes a handoff behind a committed human revision and claims only once across replicas', async () => fixture(async store => {
  const [row] = await seedHandoff(store);
  const parsed = scheduler.readProductionDemoConfig(env(handoffApproval))!;
  const config = { ...parsed, mode: 'apply' as const };
  const clock = () => new Date(handoffAt('14:02'));
  const replica = new WorkspaceStore(store.pool);
  await replica.init();
  const manual = await store.pool.connect();
  let pending: ReturnType<ReturnType<typeof scheduler.createProductionDemoSchedule>['tick']> | undefined;
  try {
    const { rows: [{ pid }] } = await manual.query('SELECT pg_backend_pid() AS pid');
    await manual.query('BEGIN');
    await manual.query('SELECT id FROM tschutes_v2_lock WHERE id = 1 FOR UPDATE');
    pending = scheduler.createProductionDemoSchedule(replica, config, clock).tick();
    await expect.poll(async () => (await store.pool.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
      WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked`, [pid])).rows[0].blocked).toBe(true);
    await manual.query("UPDATE tschutes_v2_documents SET data = jsonb_set(data, '{revision}', '2') WHERE kind = 'production-shift' AND id = $1", [row.id]);
    await manual.query('COMMIT');
    expect(await pending).toMatchObject([{ result: { status: 'handoff_conflict' } }]);
    expect(await store.readOnlyTransaction(tx => tx.list(productionDemoRunKind))).toEqual([]);
  } finally {
    await manual.query('ROLLBACK');
    manual.release();
    await pending?.catch(() => {});
  }
  await store.transaction(tx => tx.put('production-shift', row.id, row));
  const results = (await Promise.all([store, replica].map(workspace => scheduler.createProductionDemoSchedule(workspace, config, clock).tick()))).flat();
  expect(results.filter(({ result }) => 'adopted' in result && result.adopted === 20)).toHaveLength(1);
  expect(await store.readOnlyTransaction(tx => tx.list(productionDemoRunKind))).toHaveLength(1);
}));


it('pins Swing edits against later saves and uses the same breaks for gate time and refresher overlap', async () => fixture(async store => {
  let time = '2026-12-18T23:00:00.000Z';
  const approval = { ...config, swing: { ...crew, roster: ten }, activatedAt: '2026-12-18T22:59:59.000Z' };
  const configuration = scheduler.readProductionDemoConfig(env(approval))!;
  const schedule = scheduler.createProductionDemoSchedule(store, { ...configuration, mode: 'apply' }, () => new Date(time));
  const save = (revision: number, pairs: number[][]) => store.transaction(tx => production(tx,
    { id: 'fixture-owner', username: 'fixture-owner', role: 'owner' } as any, 'production-demo-breaks-save',
    { shift: 'swing', revision, slots: pairs.map(([startMinute, endMinute]) => ({ startMinute, endMinute })) }, ''));
  await save(1, [[75, 150], [225, 255], [420, 435], [540, 555]]);
  expect(await schedule.tick()).toMatchObject([{ result: { opened: 10 } }]);
  await save(2, [[120, 135], [270, 300], [420, 435], [540, 555]]);
  time = '2026-12-19T02:00:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { rotated: 10 } }]);
  time = '2026-12-19T02:30:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { trainingStarted: 0 } }]);
  time = '2026-12-19T10:01:00.000Z';
  expect(await schedule.tick()).toMatchObject([{ result: { closed: 10 } }]);
  const records = await store.transaction(tx => tx.list<ProductionShift>('production-shift'));
  expect(records).toHaveLength(10);
  for (const row of records) {
    expect(row.segments.every(v => v.kind === 'production' && v.countSource === 'simulated')).toBe(true);
    expect(row.segments.reduce((total, v) => total + (v.extras?.interruptionMinutes ?? 0), 0)).toBe(135);
  }
  const ledger = await store.readOnlyTransaction(tx => tx.get(productionDemoRunKind, '2026-12-18:swing'));
  expect(ledger.breakSchedule).toMatchObject({ revision: 2, slots: [{ startMinute: 75, endMinute: 150 },
    { startMinute: 225, endMinute: 255 }, { startMinute: 420, endMinute: 435 }, { startMinute: 540, endMinute: 555 }] });
}));
