import { isIP } from 'node:net';
import { Pool } from 'pg';
import { createProductionDemoAdapter, productionDemoHandoffDate, productionDemoStartupDate, validProductionDemoHandoff,
  validProductionDemoStartup, type ProductionDemoApproval } from './workspace/production-demo-adapter.js';
import { demoShiftWindow } from './workspace/production-demo-planning.js';
import { dayOffset, productionConfig, workToday } from './workspace/production-model.js';
import { WorkspaceStore } from './workspace/store.js';

const scope = 'approved_fictional_arr';
const minute = 60_000;
type Crew = Pick<ProductionDemoApproval, 'roster' | 'products'>;
type Config = Readonly<{
  mode: 'preview' | 'apply'; activatedAt: string; managerId: string;
  day?: Crew; swing?: Crew; catchUp?: NonNullable<ProductionDemoApproval['startup']>;
  handoff?: NonNullable<ProductionDemoApproval['handoff']>;
  database: { host: string; port: number; database: string; user: string; password: string; ca?: string };
}>;

const invalid = () => new Error('Invalid production demo scheduler configuration');
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const token = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const utcTimestamp = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && new Date(value).toISOString() === value;

function readCrew(value: unknown): Crew {
  if (!record(value) || !only(value, ['roster', 'products']) || !Array.isArray(value.roster) ||
      !value.roster.length || value.roster.length > 30 || !Array.isArray(value.products) ||
      !value.products.length || value.products.length > 30) throw invalid();
  const roster = value.roster, products = value.products, stages = productionConfig.stages;
  if (!products.every(p => record(p) && only(p, ['productId', 'productRevision', 'initialStage', 'rates']) &&
      token(p.productId) && revision(p.productRevision) && typeof p.initialStage === 'string' && stages.includes(p.initialStage) &&
      record(p.rates) && Object.keys(p.rates).length === stages.length && stages.every(stage => {
        const rate = (p.rates as Record<string, unknown>)[stage];
        return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= Number.MAX_SAFE_INTEGER / 24;
      })) || !roster.every(r => record(r) && only(r, ['operatorId', 'productId', 'reassignmentProductIds']) &&
      typeof r.operatorId === 'string' && /^person-(?:[1-9]|[12]\d|30)$/.test(r.operatorId) &&
      products.some(p => p.productId === r.productId) && (r.reassignmentProductIds === undefined ||
        Array.isArray(r.reassignmentProductIds) && r.reassignmentProductIds.length > 0 &&
        new Set(r.reassignmentProductIds).size === r.reassignmentProductIds.length &&
        r.reassignmentProductIds.every(id => id !== r.productId && products.some(p => p.productId === id)))) ||
      new Set(roster.map(r => r.operatorId)).size !== roster.length || new Set(products.map(p => p.productId)).size !== products.length ||
      !products.every(p => roster.some(r => r.productId === p.productId || r.reassignmentProductIds?.includes(p.productId)))) throw invalid();
  return { roster, products };
}

export function readProductionDemoConfig(env: NodeJS.ProcessEnv): Config | undefined {
  const mode = env.ARR_PRODUCTION_DEMO_MODE;
  if (mode === undefined || mode === 'off') return undefined;
  if ((mode !== 'preview' && mode !== 'apply') || env.ARR_PRODUCTION_DEMO_DATASET !== scope ||
      env.TSCHUTES_LOCAL === 'true' || env.DATABASE_SSL === 'false' || !env.DATABASE_URL ||
      !env.ARR_PRODUCTION_DEMO_APPROVAL || env.ARR_PRODUCTION_DEMO_APPROVAL.length > 32_768) throw invalid();
  try {
    const raw: unknown = JSON.parse(env.ARR_PRODUCTION_DEMO_APPROVAL);
    if (!record(raw) || !only(raw, ['database', 'activatedAt', 'managerId', 'day', 'swing', 'catchUp', 'handoff']) || !token(raw.managerId) ||
        !record(raw.database) || !only(raw.database, ['host', 'port', 'name']) || !utcTimestamp(raw.activatedAt) ||
        (!raw.day && !raw.swing)) throw invalid();
    const url = new URL(env.DATABASE_URL);
    const host = url.hostname, port = Number(url.port || '5432'), database = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !user || !password || user.includes('\0') || password.includes('\0') || url.hash ||
        !host.includes('.') || isIP(host) || !/^[a-z0-9.-]+$/.test(host) || /(?:^|\.)(?:localhost|local)\.?$/.test(host) ||
        !token(database) || host !== raw.database.host || port === 0 || port !== raw.database.port || database !== raw.database.name ||
        [...url.searchParams].some(([key, value]) => key !== 'sslmode' || !['require', 'verify-ca', 'verify-full'].includes(value))) throw invalid();
    const { activatedAt } = raw;
    const day = raw.day === undefined ? undefined : readCrew(raw.day);
    const swing = raw.swing === undefined ? undefined : readCrew(raw.swing);
    let catchUp: Config['catchUp'];
    if (raw.catchUp !== undefined) {
      const c = raw.catchUp;
      if (!day || !record(c) || !only(c, ['workDate', 'shift', 'deadline', 'close']) || c.workDate !== productionDemoStartupDate ||
          c.shift !== 'day' || !utcTimestamp(c.deadline) || !Array.isArray(c.close) ||
          !c.close.every(pin => record(pin) && only(pin, ['id', 'revision', 'segmentId', 'operatorId', 'workDate', 'shift'])) ||
          !validProductionDemoStartup({ deadline: c.deadline, close: c.close }, activatedAt, day.roster)) throw invalid();
      catchUp = { deadline: c.deadline, close: c.close };
    }
    let handoff: Config['handoff'];
    if (raw.handoff !== undefined) {
      const h = raw.handoff;
      if (!day || catchUp || !record(h) || !only(h, ['workDate', 'shift', 'deadline', 'records']) ||
          h.workDate !== productionDemoHandoffDate || h.shift !== 'day' || !utcTimestamp(h.deadline) || !Array.isArray(h.records) ||
          !h.records.every(pin => record(pin) && only(pin, ['id', 'revision', 'segmentId', 'operatorId', 'productId', 'stage'])) ||
          !validProductionDemoHandoff({ deadline: h.deadline, records: h.records }, activatedAt, day.roster)) throw invalid();
      handoff = { deadline: h.deadline, records: h.records };
    }
    return { mode, activatedAt, managerId: raw.managerId, day, swing, catchUp, handoff, database: { host, port, database, user, password, ca: env.ARR_PRODUCTION_DEMO_DATABASE_CA || env.TSCHUTES_DATABASE_CA } };
  } catch {
    throw invalid();
  }
}

/** The adapter owns event timings and writes; the scheduler only selects bounded, approved windows. */
export function createProductionDemoSchedule(store: WorkspaceStore, config: Config, clock = () => new Date()) {
  const { activatedAt, catchUp, mode } = config;
  const activation = Date.parse(activatedAt);
  return {
    async tick(signal?: AbortSignal) {
      const now = clock(), time = now.getTime();
      const outcomes: { workDate: string; shift: 'day' | 'swing'; result: Awaited<ReturnType<ReturnType<typeof createProductionDemoAdapter>['tick']>> }[] = [];
      if (time < activation || signal?.aborted) return outcomes;
      const today = workToday(now);
      for (const [workDate, shift] of [[dayOffset(today, -1), 'swing'], [today, 'day'], [today, 'swing']] as const) {
        if (signal?.aborted) break;
        const crew = config[shift], window = crew && demoShiftWindow(workDate, shift);
        if (!crew || !window) continue;
        const start = Date.parse(window.start), end = Date.parse(window.end);
        const startup = shift === 'day' && workDate === productionDemoStartupDate ? catchUp : undefined;
        const handoff = shift === 'day' && workDate === productionDemoHandoffDate ? config.handoff : undefined;
        if ((!startup && !handoff && start < activation) || time < start || time > end + 15 * minute) continue;
        const adapter = createProductionDemoAdapter(store, {
          scope, activatedAt, managerId: config.managerId, workDate, shift, ...crew, ...(startup ? { startup } : {}),
          ...(handoff ? { handoff } : {}),
        }, { enabled: true, mode }, clock);
        outcomes.push({ workDate, shift, result: await adapter.tick() });
      }
      return outcomes;
    },
  };
}

type FailureCategory = 'database_tls' | 'database_network' | 'database_auth' | 'database_connection' |
  'workspace_check' | 'workspace_unavailable' | 'database_session_setup';

class SchedulerFailure extends Error {
  constructor(readonly category: FailureCategory) { super(category); }
}

function startupFailure(error: unknown): SchedulerFailure {
  if (error instanceof SchedulerFailure) return error;
  // Match exact known codes; never log the code or other driver/server fields.
  switch (record(error) ? error.code : undefined) {
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'CERT_HAS_EXPIRED':
    case 'CERT_NOT_YET_VALID':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_GET_ISSUER_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return new SchedulerFailure('database_tls');
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'ECONNREFUSED':
    case 'ECONNRESET':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return new SchedulerFailure('database_network');
    case '28000':
    case '28P01':
      return new SchedulerFailure('database_auth');
    default:
      return new SchedulerFailure('database_connection');
  }
}

/** Run the next tick only after this one settles, even if it has passed its deadline. */
export function startProductionDemoLoop(tick: (signal: AbortSignal) => Promise<void>,
  report: (status: 'tick_timed_out' | 'tick_failed', category?: FailureCategory) => void) {
  const cadence = 30_000;
  let stopped = false, failures = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined, controller: AbortController | undefined;
  const launch = () => {
    if (stopped) return;
    const current = controller = new AbortController();
    let failed = false;
    const deadline = setTimeout(() => {
      failed = true;
      current.abort();
      if (!stopped) report('tick_timed_out');
    }, 25_000);
    deadline.unref();
    running = Promise.resolve().then(() => current.signal.aborted ? undefined : tick(current.signal)).catch((error: unknown) => {
      if (!stopped && !failed) report('tick_failed', error instanceof SchedulerFailure ? error.category : undefined);
      failed = true;
    }).finally(() => {
      clearTimeout(deadline);
      failures = failed ? Math.min(failures + 1, 3) : 0;
      if (!stopped) {
        pending = setTimeout(launch, cadence * 2 ** Math.max(0, failures - 1));
        pending.unref();
      }
    });
  };
  launch();
  return { async stop() { stopped = true; clearTimeout(pending); controller?.abort(); await running; } };
}

// The access app owns provisioning. Preview and apply both require an already initialized workspace.
class ProvisionedWorkspaceStore extends WorkspaceStore {
  override async init() { /* Pool verifies the real database and workspace on each new connection. */ }
}

export function startHostedProductionDemoScheduler(env = process.env) {
  let config: Config | undefined;
  try { config = readProductionDemoConfig(env); }
  catch { console.warn('[production-demo] disabled: invalid configuration'); return; }
  if (!config) return;
  const { ca, ...database } = config.database;
  const pool = new Pool({
    ...database, max: 1, ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    application_name: 'arr-production-demo', options: '-c search_path=public',
    connectionTimeoutMillis: 5_000, idleTimeoutMillis: 60_000, lock_timeout: 2_000,
    statement_timeout: 5_000, query_timeout: 7_000, idle_in_transaction_session_timeout: 5_000,
    onConnect: async (client) => {
      const { rows: [row] } = await client.query(`SELECT current_database() AS name,
        current_setting('transaction_timeout', true) IS NOT NULL AS has_transaction_timeout,
        to_regclass('public.tschutes_v2_documents') IS NOT NULL AS has_documents
        FROM public.tschutes_v2_lock WHERE id=1`).catch(() => { throw new SchedulerFailure('workspace_check'); });
      if (row?.name !== database.database || !row.has_documents) throw new SchedulerFailure('workspace_unavailable');
      if (row.has_transaction_timeout) {
        await client.query('SET transaction_timeout = 15000').catch(() => { throw new SchedulerFailure('database_session_setup'); });
      }
    },
  });
  pool.on('error', () => console.warn('[production-demo] idle_connection_error'));
  const schedule = createProductionDemoSchedule(new ProvisionedWorkspaceStore(pool), config);
  let ready = false;
  let previous = new Map<string, string>();
  const loop = startProductionDemoLoop(async (signal) => {
    if (!ready) {
      try { await pool.query('SELECT 1'); }
      catch (error) { throw startupFailure(error); }
      if (signal.aborted) return;
      ready = true;
      console.info('[production-demo] database_verified');
    }
    const results = await schedule.tick(signal);
    if (signal.aborted) return;
    const current = new Map<string, string>();
    for (const { workDate, shift, result } of results) {
      const key = `${workDate}:${shift}`;
      const summary = JSON.stringify(result); // Adapter returns status + aggregate counts only.
      current.set(key, summary);
      if (summary !== previous.get(key)) console.info('[production-demo]', key, summary);
    }
    previous = current;
  }, (status, category) => console.warn(`[production-demo] ${status}${category ? ` ${category}` : ''}`));
  return { async stop() { await loop.stop(); await pool.end(); } };
}
