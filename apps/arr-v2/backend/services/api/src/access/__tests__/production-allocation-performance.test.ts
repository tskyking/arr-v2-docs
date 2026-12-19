import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { chromium, expect as browserExpect } from '@playwright/test';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createAccessHandler } from '../handler.js';
import { AccessStore } from '../store.js';
import { sha256 } from '../workspace/model.js';
import { DEFAULT_ALLOCATION_PROFILE, FGI_BASE } from '../workspace/production-allocations.js';
import { dayOffset, productionConfig } from '../workspace/production-model.js';
import { WorkspaceStore } from '../workspace/store.js';

const chrome = [process.env.CHROME_PATH, chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find(p => p && existsSync(p));
const socket = process.env.ARR_FGI_TEST_SOCKET;
const range = { from: '2026-12-08', to: '2026-12-18' };
const [first, second] = FGI_BASE;
const token = 'local-fgi-manager-fixture-session';
const stages = productionConfig.stages;
const packaging = stages.at(-1)!;
const profiles = DEFAULT_ALLOCATION_PROFILE.map(profile => profile.operation === packaging ? { ...profile, localScrapRateBps: 100 } : profile);
// Browser lexical state, used only to wait for the initial real page to settle.
declare const S: { busy: boolean | string };

type Statement = { sql: string; kind: unknown; rows: number; ms: number };
const shiftReads = (sql: Statement[]) => sql.filter(s => s.sql.startsWith('SELECT') && (s.kind === 'production-shift' || s.sql.includes("kind='production-shift'")));
async function fixture() {
  // Optional native probe is intentionally restricted to a disposable Unix socket database.
  if (socket && !socket.startsWith('/')) throw new Error('Expected an absolute PostgreSQL socket directory');
  const pgOptions = { host: socket, port: 5489, database: 'arr_fgi_disposable' };
  const schema = `fgi_${randomUUID().replaceAll('-', '')}`;
  const admin = socket ? new Pool(pgOptions) : undefined;
  await admin?.query(`CREATE SCHEMA ${schema}`);
  const native = admin ? new Pool({ ...pgOptions, application_name: schema, options: `-c search_path=${schema}` }) : undefined;
  const db = native ? undefined : new PGlite();
  const trace = new AsyncLocalStorage<Statement[]>();
  const wrap = (connection: { query: Function }) => async (sql: string, args?: unknown[]) => {
    const start = performance.now();
    let rows = 0;
    try {
      if (db && !args && sql.includes('CREATE TABLE')) { await db.exec(sql); return { rows: [] }; }
      const result = await connection.query(sql, args);
      rows = result.rows?.length || 0;
      return result;
    } finally {
      trace.getStore()?.push({ sql, kind: args?.[0], rows, ms: performance.now() - start });
    }
  };
  const pool = { query: wrap(native || db!), connect: async () => {
    const client = native ? await native.connect() : undefined;
    return { query: wrap(client || db!), release: () => client?.release() };
  } } as unknown as Pool;
  const store = new WorkspaceStore(pool);
  await store.init();
  await store.transaction(async tx => {
    await tx.put('user', 'owner', { id: 'owner', username: 'fixture-owner', active: true });
    await tx.put('user', 'manager', { id: 'manager', username: 'fixture-manager', active: true, role: 'manager', forms: ['arr'], generation: 1 });
    await tx.put('session', sha256(token), { user: 'manager', generation: 1, expires: new Date(Date.now() + 86400000).toISOString() });
    for (let offset = 0; offset < 11; offset++) {
      const workDate = dayOffset(range.from, offset);
      const rows = FGI_BASE.map(([family, weight]) => ({ family, quantity: Math.floor(weight / 11) + Number(offset < weight % 11) }));
      await tx.put('production-fgi', workDate, { id: workDate, workDate, rows, revision: 1, provenance: 'manual_demo' });
    }
  });
  const handler = createAccessHandler(new AccessStore(pool), true);
  const traces: { route: string; sql: Statement[]; ms: number }[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://local').pathname.replace(/^\/api/, '');
    const sql: Statement[] = [], start = performance.now();
    void trace.run(sql, async () => {
      await handler(req, res, path);
      if (path.includes('/v2/production-allocation-')) traces.push({ route: path.split('/').at(-1)!, sql, ms: performance.now() - start });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/access-demo/`;
  const post = (route: string, input: object, session = token) => fetch(`${root}v2/production-${route}`, { method: 'POST', body: JSON.stringify(input), headers: { 'Content-Type': 'application/json', 'X-ARR-Request': '1', Cookie: `tschutes_workspace=${session}` } });
  const close = async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    await (native ? native.end() : db!.close());
    if (admin) {
      try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
      finally { await admin.end(); }
    }
  };
  try {
    const catalog = await post('catalog', {});
    if (!catalog.ok) throw new Error(`Catalog fixture boot: ${catalog.status} ${await catalog.text()}`);
    const { products } = await catalog.json();
    const productIds = new Map(products.map((p: { id: string; name: string }) => [p.name, p.id]));
    await store.transaction(tx => tx.putMany('production-shift', Array.from({ length: 18 * 30 }, (_, n) => {
      const offset = Math.floor(n / 30) - 1, associate = n % 30;
      const workDate = dayOffset(range.from, offset - 5);
      const operator = `person-${associate + 1}`, id = `${operator}-${workDate}`;
      // Rotate which steps are worked, with two main products and incidental catalog products.
      // The third slot is a zero-net transition. Blank and numeric zero remain distinct.
      const at = (mins: number) => new Date(Date.parse(`${workDate}T16:00:00Z`) + mins * 60000).toISOString();
      const segments = [0, 1, 2, 3, 4, ...(associate === 2 ? [5] : [])].map(slot => {
        const family = FGI_BASE[slot === 0 ? 0 : slot === 1 || slot === 2 || slot === 5 ? 1 : 2 + (associate % 15)][0];
        const stage = slot === 2 || slot === 5 || (slot === 1 && associate < 3) ? packaging : stages[(associate + offset + slot + stages.length) % stages.length];
        const start = [0, 135, 270, 275, 390, 510][slot], end = [135, 270, 275, 390, 510, 540][slot];
        const reportedMoves = slot === 2 ? null : slot === 5 ? 9 : [null, 0, 25][associate % 3];
        const interruptionMinutes = slot === 5 ? 10 : slot === 2 || (slot === 1 && associate === 0) ? end - start : (associate + offset + 9) % 9;
        return { id: String(slot), kind: 'production', stage, start: at(start), end: at(end), product: family, productId: productIds.get(family), reportedMoves, extras: { interruptionMinutes }, ...(slot === 5 ? { countSource: 'simulated' } : {}) };
      });
      return { id, data: { id, operator, username: operator, workDate, team: 'Team A', status: 'closed', shift: 'day', revision: 2, segments, shares: {}, history: [] } };
    })));
    return { native, schema, store, root, post, close, traces };
  } catch (e) { await close(); throw e; }
}

function inspectPreview(out: any) {
  expect(out.operations).toHaveLength(stages.length);
  for (const op of out.operations) {
    expect(op.canAllocate).toBe(true);
    expect(op.associates.reduce((n: number, row: any) => n + row.proposed, 0)).toBe(op.target);
    expect(op.associates.every((row: any) => row.minutes > 0)).toBe(true);
  }
}

it('calculates product B after saving adjusted product A without changing A', async () => {
  const f = await fixture();
  const browser = chrome ? await chromium.launch({ executablePath: chrome }) : undefined;
  try {
    const parse = async (response: Response) => { expect(response.status).toBe(200); return response.json(); };
    const board = await parse(await f.post('allocation-board', range));
    expect(board.products.reduce((sum: number, p: any) => sum + p.fgi, 0)).toBe(14000);
    let one: any, two: any, saved: any;
    if (browser) {
      const ctx = await browser.newContext();
      await ctx.addCookies([{ name: 'tschutes_workspace', value: token, url: f.root, httpOnly: true }]);
      const page = await ctx.newPage();
      const posted = (route: string) => page.waitForResponse(r => r.url().endsWith(`/production-${route}`));
      const browserTimes: number[] = [];
      await page.goto(`${f.root}production.html`);
      // The nav renders before the initial guarded workspace load settles.
      await expect.poll(() => page.evaluate(() => S.busy)).toBe(false);
      await page.getByRole('button', { name: /FGI/ }).click();
      await browserExpect(page.locator('#allocation-range input[name="from"]')).toBeVisible();
      await expect.poll(() => page.evaluate(() => S.busy)).toBe(false);
      await page.locator('#allocation-range input[name="from"]').fill(range.from);
      await page.locator('#allocation-range input[name="to"]').fill(range.to);
      const loaded = posted('allocation-board');
      await page.getByRole('button', { name: 'Apply range' }).click();
      expect((await loaded).ok()).toBe(true);
      const open = async (family: string) => {
        const row = page.locator('[data-allocation-product]').filter({ has: page.getByText(family, { exact: true }) });
        await row.getByRole('button', { name: 'Allocate', exact: true }).click();
        await browserExpect(row.locator('[data-calculate-allocation]')).toBeVisible();
        await row.locator(`[data-allocation-operation="${packaging}"] [data-scrap-rate]`).fill('1');
        await row.evaluate(el => {
          el.querySelector('[data-calculate-allocation]')!.addEventListener('click', () => {
            const start = performance.now(), observer = new MutationObserver(() => {
              if (!el.querySelector('[data-allocation-input]:enabled')) return;
              el.setAttribute('data-test-calc-ms', String(performance.now() - start));
              observer.disconnect();
            });
            observer.observe(el, { childList: true, subtree: true });
          }, { once: true });
        });
        const calculating = posted('allocation-calculate');
        await row.getByRole('button', { name: 'Calculate proposed allocations' }).click();
        const response = await calculating;
        expect(response.status()).toBe(200);
        const out = await response.json();
        await browserExpect(row.locator('[data-allocation-input]').first()).toBeEnabled();
        browserTimes.push(Number(await row.getAttribute('data-test-calc-ms')));
        return { row, out };
      };
      const a = await open(first[0]); one = a.out;
      const values = a.row.locator('[data-allocation-input]');
      await values.nth(0).fill(String(Number(await values.nth(0).inputValue()) - 1));
      await values.nth(1).fill(String(Number(await values.nth(1).inputValue()) + 1));
      await a.row.locator('[name="allocationReason"]').fill('Synthetic adjusted fixture');
      expect(await f.store.readOnlyTransaction(tx => tx.list('production-allocation-run'))).toEqual([]);
      const saving = posted('allocation-run-save');
      await a.row.getByRole('button', { name: 'Save balanced allocation' }).click();
      const response = await saving;
      expect(response.status()).toBe(200);
      saved = (await response.json()).run;
      await browserExpect(page.locator('#notice')).toContainText('Balanced product allocation saved');
      const b = await open(second[0]); two = b.out;
      const packTable = b.row.locator(`[data-allocation-operation="${packaging}"] table`);
      await browserExpect(packTable.locator('th')).toHaveText(['Mfg. Associate','Eligible hours','Gate Passes','Sim Gate Passes','Prior Manager Allocation','Manager allocation']);
      const mixedRow = packTable.locator('tbody tr').filter({has: page.locator('[data-operator="person-3"]')});
      await browserExpect(mixedRow.locator('td').nth(2)).toHaveText('275');
      await browserExpect(mixedRow.locator('td').nth(3)).toHaveText('99');
      if (socket) console.info('FGI Chromium click-to-enabled ms:', browserTimes.map(n => +n.toFixed(1)));
    } else {
      one = await parse(await f.post('allocation-calculate', { ...range, family: first[0], profileOverrides: profiles }));
      const operations = one.operations.map((op: any) => ({ ...op, allocations: op.associates.map((a: any) => ({ operator: a.operator, allocated: a.proposed })) }));
      operations.at(-1).allocations[0].allocated--;
      operations.at(-1).allocations[1].allocated++;
      saved = (await parse(await f.post('allocation-run-save', { ...range, family: first[0], profileOverrides: profiles, operations, fingerprint: one.fingerprint, revision: 0, adjustmentReason: 'Synthetic adjusted fixture' }))).run;
      two = await parse(await f.post('allocation-calculate', { ...range, family: second[0], profileOverrides: profiles }));
    }
    inspectPreview(one); inspectPreview(two);
    // Captured on origin/main with the same fixture, before batching source reads.
    expect(one.fingerprint).toBe('6e014dcf29337a26ec9b9c05d0511bd21fdee4a04f8a4345acacd14327237826');
    expect([one.fgi, two.fgi]).toEqual([first[1], second[1]]);
    expect(new Set(two.sourceRevisions.flatMap((v: any) => v.sources.map((s: any) => s.operator))).size).toBe(29);
    const pack = two.operations.at(-1);
    expect(pack.associates.some((a: any) => a.operator === 'person-1')).toBe(false);
    expect(pack.associates.find((a: any) => a.operator === 'person-2')).toMatchObject({ gatePasses: 0, partialGatePasses: false, simGatePasses: null });
    expect(pack.associates.find((a: any) => a.operator === 'person-3')).toMatchObject({ gatePasses: 275, partialGatePasses: false, simGatePasses: 99 });
    const simulated = two.sourceRevisions.at(-1).sources.filter((s: any) => s.simGatePasses !== undefined);
    expect(simulated).toHaveLength(11);
    expect(simulated.every((s: any) => s.operator === 'person-3' && s.minutes === 20 && s.reportedMoves === null)).toBe(true);
    expect(pack.associates.some((a: any) => a.gatePasses === null && a.partialGatePasses)).toBe(true);
    expect(two).toMatchObject({ revision: 0, savedFingerprint: null, stale: false });
    expect(await f.store.readOnlyTransaction(tx => tx.list('production-allocation-run'))).toEqual([saved]);
    if (socket) for (const { route, ms, sql } of f.traces) {
      const shifts = shiftReads(sql);
      console.info('FGI HTTP SQL trace', { route, ms: +ms.toFixed(1), statements: sql.length, shiftReads: shifts.length, shiftDocs: shifts.reduce((n, s) => n + s.rows, 0), shiftSQLms: +shifts.reduce((n, s) => n + s.ms, 0).toFixed(1), lockMs: +sql.filter(s => s.sql.includes('FOR UPDATE')).reduce((n, s) => n + s.ms, 0).toFixed(1) });
    }
    const last = f.traces.filter(t => t.route === 'production-allocation-calculate').at(-1)!;
    if (f.native) {
      // Diagnostic: with a separate transaction holding the workspace writer lock,
      // distinguish a pending HTTP response from time spent calculating allocations.
      const holder = await f.native.connect();
      let calculation: Promise<Response> | undefined;
      const start = performance.now();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM tschutes_v2_lock WHERE id=1 FOR UPDATE');
        calculation = f.post('allocation-calculate', { ...range, family: second[0], profileOverrides: profiles });
        await expect.poll(async () => (await f.native!.query(
          `SELECT wait_event_type FROM pg_stat_activity
           WHERE application_name=$1 AND state='active' AND pg_backend_pid()<>pid AND query LIKE '%FOR UPDATE'`,
          [f.schema],
        )).rows.map(row => row.wait_event_type)).toContain('Lock');
        console.info('FGI PostgreSQL confirmed workspace lock wait; releasing after ms:', +(performance.now() - start).toFixed(1));
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await calculation?.catch(() => undefined);
      }
      expect((await calculation)?.status).toBe(200);
      expect(await f.store.readOnlyTransaction(tx => tx.list('production-allocation-run'))).toEqual([saved]);
    }
    expect(shiftReads(last.sql).map(s => s.rows)).toEqual([480]);
  } finally { await browser?.close(); await f.close(); }
}, 30000);
