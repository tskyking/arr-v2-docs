import { PGlite } from '@electric-sql/pglite';
import { chromium } from '@playwright/test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initialDefinition } from '../workspace/production-forms.js';
import type { User } from '../workspace/model.js';
import { shiftRoutes, type ProductionShift } from '../workspace/production-shifts.js';
import { WorkspaceStore } from '../workspace/store.js';

const browserExecutable = [process.env.CHROME_PATH, chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
const browserIt = browserExecutable ? it : it.skip;
const asset = (name: string) => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8');
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// Same disposable, in-memory PGlite adapter as the ARR workspace fixture.
// Count actual SQL calls, including BEGIN, workspace row lock, and COMMIT.
const crew = Array.from({ length: 30 }, (_, i) => `person-${i + 1}`);
const manager = { id: 'manager', username: 'manager', role: 'manager', forms: ['arr'] } as User;
const form = { identity: 'production-demo-arr', version: '0.1.0', definition: initialDefinition('arr') };
const makeShift = (operator: string, workDate: string, closed = false): ProductionShift => ({
  id: `${operator}:${workDate}`, operator, username: operator, workDate, shift: 'day', team: 'Team A',
  status: closed ? 'closed' : 'in_progress', revision: 1,
  segments: [{ id: `${operator}:segment`, kind: 'production', start: `${workDate}T12:00:00.000Z`,
    end: closed ? `${workDate}T22:30:00.000Z` : null, stage: 'Packaging', station: 'P1',
    product: 'Sleeves', productId: 'sleeves', reportedMoves: null }],
  data: {}, formSnapshot: form, createdAt: `${workDate}T12:00:00.000Z`, updatedAt: `${workDate}T12:00:00.000Z`,
  shares: {}, readiness: null, history: [],
});

describe('bulk shift SQL budget (disposable PostgreSQL via PGlite)', () => {
  let db: PGlite, store: WorkspaceStore;
  let queries = 0;
  const run = async (route: string, input: unknown, actor = manager) => {
    const startQueries = queries, startTime = performance.now();
    const value = await store.transaction(tx => shiftRoutes(tx, actor, undefined, route, input));
    return { value, queries: queries - startQueries, ms: Number((performance.now() - startTime).toFixed(1)) };
  };
  beforeAll(async () => {
    db = new PGlite();
    const query = async (sql: string, args?: unknown[]) => {
      queries++;
      if (sql.includes('CREATE TABLE') && !args) { await db.exec(sql); return { rows: [] }; }
      return db.query(sql, args);
    };
    store = new WorkspaceStore({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool);
    await store.init();
    await store.transaction(async tx => {
      await tx.put('production-settings', 'main', { crewAssignments: Object.fromEntries(crew.map(id => [id, { team: 'Team A', managerIds: [manager.id] }])) });
      await tx.put('production-form', 'arr', form);
      for (const id of crew) await tx.put('production-operator', id, { id, username: id, active: true });
    });
  });
  afterAll(async () => { await db.close(); });

  browserIt.each(['preview first', 'cancel first', 'confirm pending', 'confirm response lost'])('resolves the Test C preview lock after real Chromium navigation (%s)', async order => {
    const confirming = order.startsWith('confirm'), loseResponse = order === 'confirm response lost';
    const workDate = confirming ? '2026-10-09' : order === 'preview first' ? '2026-10-06' : '2026-10-07';
    const shift = makeShift(crew[0], workDate);
    await store.transaction(tx => tx.put('production-shift', shift.id, shift));
    const [html, source, qr] = await Promise.all(['production.html', 'production.js', 'station-qr.js'].map(asset));
    const body = html.match(/<body>([\s\S]*)<\/body>/)?.[1] || '';
    const firstArrived = gate(), firstMayExecute = gate(), firstExecuted = gate(), firstMayRespond = gate();
    let reviews = 0, firstStatus: number | undefined, freshStatus: number | undefined, previewToken: string;
    const trace: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`${body}<script>${qr}</script><script>${source}</script>`); }
      if (req.url === '/away') { res.setHeader('Content-Type', 'text/html'); return res.end('<h1>Different document</h1>'); }
      const route = req.url?.split('/').at(-1);
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (route === 'production-catalog') return json({ user: manager, operators: [], products: [], forms: [], config: { teams: ['Team A'], stages: ['Packaging'], crewAssignments: {} }, capabilities: { operationalManager: true } });
      if (route === 'production-shift-list') return json({ shifts: [await store.transaction(tx => tx.get('production-shift', shift.id))], readiness: [], canManage: true, productHours: {} });
      if (route === 'production-shift-quick-status') return json({ day: { enabled: true }, swing: {} });
      if (!route?.startsWith('production-shift-test-c-bulk-')) return json({ shifts: [], products: [] });
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString());
        const action = route.split('-').at(-1), isPreview = action === 'preview';
        const first = confirming ? action === 'confirm' : isPreview && ++reviews === 1;
        if (first) { firstArrived.release(); await firstMayExecute.promise; }
        // Model a request still waiting to reach the API: if Chromium drops
        // the connection during navigation, the mutation never gets dispatched.
        if (confirming && first && res.destroyed) { trace.push('confirm:disconnected'); firstExecuted.release(); return; }
        let value, status = 200;
        try { value = (await run(route, input)).value; }
        catch (error) { status = (error as { status?: number }).status ?? 500; value = { error: (error as Error).message }; }
        trace.push(`${action}:${status}`);
        if (isPreview && status === 200) previewToken = value.token;
        if (first) { firstStatus = status; firstExecuted.release(); await firstMayRespond.promise; }
        else if (isPreview) freshStatus = status;
        if (loseResponse && first) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{'); }
        else json(value, status);
      } catch (error) { if (!res.headersSent) json({ error: (error as Error).message }, 500); }
    });
    const browser = await chromium.launch({ headless: true, executablePath: browserExecutable, args: ['--disable-back-forward-cache'] });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback address');
      const root = `http://127.0.0.1:${address.port}`;
      const page = await browser.newPage();
      const review = async () => {
        await expect.poll(() => page.getByRole('button', { name: 'Open Test all Day Shift 5am' }).isEnabled()).toBe(true);
        await page.locator('#test-c-bulk').click();
        await page.locator('#review-test-c-bulk').click();
      };
      await page.goto(root);
      await page.evaluate(() => { Object.assign(window, { originalDocument: true }); });
      await review();
      if (confirming) await page.locator('#confirm-test-c-bulk').click();
      await firstArrived.promise;
      if (loseResponse) {
        firstMayExecute.release(); firstMayRespond.release();
        await page.getByText('Could not verify whether the changes were saved.', { exact: false }).waitFor({ timeout: 2000 });
        expect(await page.locator('#confirm-test-c-bulk').isDisabled()).toBe(true);
        expect(await page.locator('#change-test-c-hours').isDisabled()).toBe(true);
        await page.getByRole('button', { name: 'Close', exact: true }).click();
      }
      if (order === 'preview first') { firstMayExecute.release(); await firstExecuted.promise; expect(firstStatus).toBe(200); }
      await page.goto(`${root}/away`);
      expect(await page.getByRole('heading', { name: 'Different document' }).count()).toBe(1);
      // Before letting the pending server operation/response finish, check that
      // pagehide delivered cancellation even though it had no response token.
      if (order === 'cancel first') await expect.poll(() => trace).toEqual(['cancel:200']);
      firstMayExecute.release(); await firstExecuted.promise;
      firstMayRespond.release();
      if (confirming) {
        expect(trace).toEqual(['preview:200', 'confirm:200']);
        const saved = await store.transaction(tx => tx.get<ProductionShift>('production-shift', shift.id));
        expect(saved?.revision).toBe(2);
        expect(saved?.segments).toHaveLength(2);
        expect(await store.transaction(tx => tx.get('production-shift-test-c-bulk-lock', previewToken))).toBeUndefined();
        return;
      }
      await page.goBack();
      expect(await page.evaluate(() => Reflect.has(window, 'originalDocument'))).toBe(false);
      await review(); await expect.poll(() => freshStatus).toBe(200);
      await page.getByRole('button', { name: 'Confirm Test C +2 changeover' }).waitFor({ timeout: 2000 });
      expect(trace).toEqual(order === 'preview first' ? ['preview:200', 'cancel:200', 'preview:200'] : ['cancel:200', 'preview:409', 'preview:200']);
      expect(await store.transaction(tx => tx.get('production-shift', shift.id))).toEqual(shift);
      await page.locator('#cancel-test-c-bulk').click();
      await expect.poll(() => trace.at(-1)).toBe('cancel:200');
    } finally {
      firstMayExecute.release(); firstMayRespond.release();
      await browser.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await store.transaction(tx => tx.remove('production-shift', shift.id));
    }
  }, 15000);

  browserIt.each([
    { action: 'quick', reply: 'navigate' }, { action: 'quick-close', reply: 'navigate' },
    { action: 'quick', reply: 'null' }, { action: 'quick', reply: '{"created":[],"excluded":[]}' },
    { action: 'quick-close', reply: '{}' }, { action: 'quick-close', reply: '{"closed":[null],"excluded":[]}' },
    { action: 'test-c-bulk', reply: 'null' }, { action: 'test-c-bulk', reply: '{}' },
    { action: 'test-c-bulk', reply: '{"advanced":[{}],"excluded":[]}' },
    { action: 'quick', reply: 'empty outcome' }, { action: 'quick-close', reply: 'empty outcome' }, { action: 'test-c-bulk', reply: 'empty outcome' },
    { action: 'quick', reply: 'wrong actor' }, { action: 'quick-close', reply: 'wrong actor' }, { action: 'test-c-bulk', reply: 'wrong record' },
    { action: 'quick', reply: 'valid' }, { action: 'quick-close', reply: 'valid' }, { action: 'test-c-bulk', reply: 'valid' },
    { action: 'quick', reply: 'all excluded' }, { action: 'quick-close', reply: 'all excluded' }, { action: 'test-c-bulk', reply: 'all excluded' },
    { action: 'quick', reply: 'new skip' },
    { action: 'quick', reply: 'restore' }, { action: 'quick', reply: 'stale 503' }, { action: 'quick', reply: 'stale 200' },
  ])('handles $action Confirm with $reply in real Chromium', async ({ action, reply }) => {
    const workDate = '2026-10-12', starting = action === 'quick', closing = action === 'quick-close';
    const prefix = `production-shift-${action}`, lockKind = `${prefix}-lock`;
    const outcomeKey = starting ? 'created' : closing ? 'closed' : 'advanced';
    const excludeAll = reply === 'all excluded', newSkip = reply === 'new skip', validReply = reply === 'valid' || excludeAll || newSkip;
    const staleList = reply === 'stale 503' || reply === 'stale 200';
    const shift = makeShift(crew[0], starting ? '2026-10-11' : workDate, starting);
    // A different associate is already ineligible at Preview; it is not a Confirm outcome.
    const previewSkip = starting && (excludeAll || newSkip) ? { ...makeShift(crew[1], shift.workDate, true), segments: [] } : null;
    const conflictingShift = newSkip ? makeShift(shift.operator, workDate, true) : null;
    await store.transaction(async tx => {
      await tx.put('production-shift', shift.id, shift);
      if (previewSkip) await tx.put('production-shift', previewSkip.id, previewSkip);
    });
    const [html, source, qr] = await Promise.all(['production.html', 'production.js', 'station-qr.js'].map(asset));
    const body = html.match(/<body>([\s\S]*)<\/body>/)?.[1] || '';
    const arrived = gate(), dispatch = gate(), disconnected = gate(), finished = gate(), refreshed = gate();
    const trace: string[] = [];
    let persisted: string | undefined, token = '', committed: any, readsAfterCommit = 0, checksAfterCommit = 0;
    const server = createServer(async (req, res) => {
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`${body}<script>addEventListener('pagehide',e=>navigator.sendBeacon('/hidden',String(e.persisted)));</script><script>${qr}</script><script>${source}</script>`); }
      if (req.url === '/away') { res.setHeader('Content-Type', 'text/html'); return res.end('<h1>Different document</h1>'); }
      if (req.url === '/hidden') { persisted = text; return json({}); }
      const route = req.url?.split('/').at(-1) || '';
      if (route === 'production-catalog') return json({ user: manager, operators: [], products: [], forms: [], config: { teams: ['Team A'], stages: ['Packaging'], crewAssignments: {} }, capabilities: { operationalManager: true } });
      if (route === 'production-shift-list') {
        if (committed) {
          readsAfterCommit++;
          if (!staleList || readsAfterCommit === 1) {
            await refreshed.promise;
            if (reply === 'stale 503') return json({ error: 'Old list unavailable' }, 503);
            if (reply === 'stale 200') return json({ shifts: [], readiness: [], canManage: true });
          }
        }
        const shifts = await store.transaction(tx => tx.list<ProductionShift>('production-shift'));
        return json({ shifts, readiness: committed ? [{ id: 'authoritative', product: 'Authoritative refresh' }] : [], canManage: true, productHours: {} });
      }
      if (route === 'production-shift-quick-status') {
        if (committed) checksAfterCommit++;
        return json({ day: { enabled: !committed, closeEnabled: !committed, closeTimeReached: true }, swing: {} });
      }
      if (!route.startsWith(`${prefix}-`)) return json({ shifts: [], products: [] });
      const step = route.slice(prefix.length + 1);
      trace.push(step);
      if (step === 'confirm') {
        res.once('close', disconnected.release);
        arrived.release(); await dispatch.promise;
        // Deliberately gate before dispatch to the real API, not just before sending its reply.
        if (res.destroyed) { trace.push('disconnected'); finished.release(); return; }
      }
      try {
        if (step === 'confirm' && conflictingShift) await store.transaction(tx => tx.put('production-shift', conflictingShift.id, conflictingShift));
        const { value } = await run(route, JSON.parse(text));
        if (step === 'preview') token = value.token;
        if (step === 'confirm') {
          committed = value; finished.release();
          if (reply === 'empty outcome') return json({ [outcomeKey]: [], excluded: [], ...(starting ? { skipped: [] } : {}) });
          if (reply === 'wrong actor') return json({ ...value, [outcomeKey]: [{ ...value[outcomeKey][0], operator: crew[1] }] });
          if (reply === 'wrong record') return json({ ...value, [outcomeKey]: [{ ...value[outcomeKey][0], id: 'wrong-record' }] });
          if (reply !== 'navigate' && !validReply) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(reply === 'restore' || staleList ? 'null' : reply); }
        }
        return json(value);
      } catch (error) {
        if (step === 'confirm') finished.release();
        return json({ error: (error as Error).message }, (error as { status?: number }).status ?? 500);
      }
    });
    const browser = await chromium.launch({ headless: true, executablePath: browserExecutable, ignoreDefaultArgs: ['--disable-back-forward-cache'] });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback address');
      // Closing a page created by browser.newPage() also closes its network context.
      const context = await browser.newContext(), page = await context.newPage();
      const root = `http://127.0.0.1:${address.port}`;
      await page.goto(root);
      await page.locator('#shift-filters [name=from]').fill(workDate);
      await page.locator('#shift-filters [name=to]').fill(workDate);
      await page.getByRole('button', { name: 'Apply filters' }).click();
      const trigger = page.locator(starting ? '[data-quick-shift=day]' : closing ? '[data-quick-close=day]' : '#test-c-bulk');
      await trigger.click({ timeout: 2000 });
      if (!starting && !closing) await page.locator('#review-test-c-bulk').click();
      if (previewSkip) await page.getByRole('heading', { name: 'Will skip (1)' }).waitFor({ timeout: 2000 });
      if (excludeAll) await page.locator(starting || closing ? '[data-quick-exclude]' : '[data-test-c-exclude]').check();
      const confirmButton = page.locator(starting ? '#confirm-quick-shift' : closing ? '#confirm-quick-close' : '#confirm-test-c-bulk');
      await confirmButton.click({ timeout: 2000 });
      await arrived.promise;
      await expect.poll(() => confirmButton.isDisabled()).toBe(true);
      await confirmButton.evaluate((button: HTMLButtonElement) => button.click());
      await page.keyboard.press('Escape');
      expect(await page.locator('.quick-shift-preview[open]').count()).toBe(1);
      expect(trace).toEqual(['preview', 'confirm']);
      if (reply === 'navigate') {
        await page.goto(`${root}/away`);
        await expect.poll(() => persisted).toBe('true');
        await page.close();
        // Keep the browser running while the request gets a chance to disconnect.
        await Promise.race([disconnected.promise, new Promise(resolve => setTimeout(resolve, 300))]);
      }
      dispatch.release(); await finished.promise;
      expect(trace).toEqual(['preview', 'confirm']);
      const records = committed?.[outcomeKey];
      expect(records).toEqual(excludeAll || newSkip ? [] : [expect.objectContaining({ id: expect.any(String), operator: shift.operator, revision: starting ? 1 : 2, status: closing ? 'closed' : 'in_progress' })]);
      expect(committed.excluded).toEqual(excludeAll ? [expect.objectContaining({ operator: shift.operator })] : []);
      if (starting) expect(committed.skipped).toEqual(newSkip ? [{ username: shift.username, reason: 'A shift already exists for this work date.' }] : []);
      expect(await store.transaction(tx => tx.get(lockKind, starting || closing ? `${workDate}:day` : token))).toBeUndefined();
      const { id, revision, status, segments, history } = records[0] || conflictingShift || shift;
      expect(await store.transaction(tx => tx.get('production-shift', id))).toMatchObject({ revision, status, segments, history });
      if (validReply) {
        const message = excludeAll ? (starting ? '0 Day shift starts created.' : closing ? '0 Day shifts closed; 1 excluded.' : '0 associates changed to the next station; 1 excluded.')
          : newSkip ? '0 Day shift starts created; 1 skipped.' : starting ? '1 Day shift starts created.' : closing ? '1 Day shifts closed.' : '1 associate changed to the next station.';
        await expect.poll(() => page.locator('#notice').textContent()).toBe(message);
        refreshed.release();
        await expect.poll(() => page.locator('#readiness-list').textContent()).toContain('Authoritative refresh');
        expect(trace).toEqual(['preview', 'confirm']);
      } else if (reply !== 'navigate') {
        const unknown = 'Could not verify whether the changes were saved.';
        await page.getByText(unknown, { exact: false }).waitFor({ timeout: 2000 });
        expect(await confirmButton.isDisabled()).toBe(true);
        if (!starting && !closing) expect(await page.locator('#change-test-c-hours').isDisabled()).toBe(true);
        if (reply === 'restore') {
          await page.goto(`${root}/away`);
          await expect.poll(() => persisted).toBe('true');
          await page.evaluate(() => history.back());
          refreshed.release();
          await expect.poll(() => readsAfterCommit, { timeout: 2500 }).toBe(1);
          await expect.poll(() => page.locator('#readiness-list').textContent({ timeout: 300 })).toContain('Authoritative refresh');
          expect(await page.locator('.quick-shift-preview').count()).toBe(0);
          expect(trace).toEqual(['preview', 'confirm']);
          return;
        }
        await page.getByRole('button', { name: 'Close', exact: true }).click();
        await expect.poll(() => readsAfterCommit).toBe(1);
        await expect.poll(() => checksAfterCommit).toBe(1);
        expect(await trigger.isDisabled()).toBe(true);
        expect(await page.locator('.quick-shift-preview').count()).toBe(0);
        expect(await page.locator('#notice').textContent()).toContain(unknown);
        expect(await page.locator('#notice').getAttribute('class')).toBe('error');
        if (staleList) {
          await page.locator('#refresh-shifts').click();
          await expect.poll(() => page.locator('#readiness-list').textContent()).toContain('Authoritative refresh');
          const currentList = await page.locator('#shift-list').innerHTML();
          const staleResponse = page.waitForResponse(response => response.url().endsWith('/production-shift-list') && response.status() === (reply === 'stale 503' ? 503 : 200));
          refreshed.release();
          await (await staleResponse).finished();
          // Let the old response's continuation run before checking the current queue.
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          expect(await page.locator('#shift-list').innerHTML()).toBe(currentList);
          expect(await page.locator('#readiness-list').textContent()).toContain('Authoritative refresh');
          expect(await page.locator('#notice').isHidden()).toBe(true);
          expect(trace).toEqual(['preview', 'confirm']);
          return;
        }
        refreshed.release();
        await expect.poll(() => page.locator('#readiness-list').textContent()).toContain('Authoritative refresh');
        expect(trace).toEqual(['preview', 'confirm']);
      }
    } finally {
      dispatch.release(); refreshed.release();
      await browser.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await store.transaction(async tx => {
        await tx.removeMany('production-shift', [...new Set([shift.id, ...(previewSkip ? [previewSkip.id] : []), ...(conflictingShift ? [conflictingShift.id] : []), ...(committed?.created || []).map((r: ProductionShift) => r.id)])]);
        if (starting && excludeAll) await tx.remove('production-shift-quick-exclusion', `${manager.id}:${workDate}:day`);
        if (token) await tx.remove(lockKind, starting || closing ? `${workDate}:day` : token);
      });
    }
  }, 15000);

  it('scopes request cancellation to one Supervisor and one exact review', async () => {
    const workDate = '2026-10-08', first = makeShift(crew[0], workDate), second = makeShift(crew[1], workDate);
    await store.transaction(async tx => {
      for (const shift of [first, second]) await tx.put('production-shift', shift.id, shift);
    });
    const otherManager = { ...manager, id: 'other-manager' }, reviewer = { ...manager, role: 'reviewer' } as User;
    const requestId = `${Date.now()}-eb3064fc-58d0-4e12-b21b-31109dbfd47d`;
    const secondId = `${Date.now()}-3be0d5aa-241b-4dc7-bc8b-92b6be25df91`;
    const preview = (id: string, shift: ProductionShift) => run('production-shift-test-c-bulk-preview', { hours: 2, requestId: id, visibleShifts: [{ id: shift.id, revision: shift.revision }] });
    const cancel = (requestId: string, actor = manager) => run('production-shift-test-c-bulk-cancel', { requestId }, actor);
    try {
      await expect(cancel(requestId, reviewer)).rejects.toMatchObject({ status: 403 });
      await cancel(requestId, otherManager); // must not poison the true owner's pending request
      const active = (await preview(requestId, first)).value;
      await expect(preview(requestId, second)).rejects.toMatchObject({ status: 409 });
      const unrelated = (await preview(secondId, second)).value;
      await cancel(requestId, otherManager); // must not release the true owner's active request
      const held = () => store.transaction(tx => tx.get('production-shift-test-c-bulk-lock', active.token));
      expect(await held()).toBeDefined();
      const cancelWithToken = (token: string, actor = manager) => run('production-shift-test-c-bulk-cancel', { requestId, token }, actor);
      expect((await cancelWithToken(active.token, otherManager)).value).toEqual({ cancelled: false });
      expect((await cancelWithToken(unrelated.token)).value).toEqual({ cancelled: false });
      expect(await held()).toBeDefined();
      expect((await cancelWithToken(active.token)).value).toEqual({ cancelled: true });
      expect(await held()).toBeUndefined();
      await expect(preview(requestId, first)).rejects.toMatchObject({ status: 409 });
      expect(await store.transaction(tx => tx.get('production-shift-test-c-bulk-lock', unrelated.token))).toBeDefined();
      await expect(preview('malformed', first)).rejects.toMatchObject({ status: 400 });
      await expect(preview(`1000000000000-${requestId.split('-').slice(1).join('-')}`, first)).rejects.toMatchObject({ status: 409 });
      await run('production-shift-test-c-bulk-cancel', { token: unrelated.token }); // legacy request shape
      const legacy = (await run('production-shift-test-c-bulk-preview', { hours: 2, visibleShifts: [{ id: second.id, revision: second.revision }] })).value;
      expect((await cancelWithToken(legacy.token)).value).toEqual({ cancelled: true }); // pre-upgrade lock has no request ID
    } finally {
      await store.transaction(tx => tx.removeMany('production-shift', [first.id, second.id]));
    }
  });

  it('lets an undelivered Test C Confirm expire without mutating shifts or blocking a new review', async () => {
    const shift = makeShift(crew[0], '2026-10-10');
    await store.transaction(tx => tx.put('production-shift', shift.id, shift));
    const input = { hours: 2, visibleShifts: [{ id: shift.id, revision: shift.revision }] };
    const lockKind = 'production-shift-test-c-bulk-lock';
    try {
      const { token, expiresAt } = (await run('production-shift-test-c-bulk-preview', input)).value;
      await expect(run('production-shift-test-c-bulk-preview', input)).rejects.toMatchObject({ status: 409 });
      // Simulate passage of the full lease without changing the DB clock.
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt));
      try {
        const fresh = (await run('production-shift-test-c-bulk-preview', input)).value;
        expect(fresh.token).not.toBe(token);
        expect(await store.transaction(tx => tx.get(lockKind, token))).toBeUndefined();
        await expect(run('production-shift-test-c-bulk-confirm', { token })).rejects.toMatchObject({ status: 409 });
        expect(await store.transaction(tx => tx.get('production-shift', shift.id))).toEqual(shift);
        await run('production-shift-test-c-bulk-cancel', { token: fresh.token });
      } finally { dateNow.mockRestore(); }
    } finally { await store.transaction(tx => tx.remove('production-shift', shift.id)); }
  });

  it('previews and advances an ordered 30-associate Test C selection in constant SQL round trips', async () => {
    const workDate = '2026-10-01';
    const shifts = crew.map(id => makeShift(id, workDate)).reverse();
    await store.transaction(async tx => {
      for (const shift of shifts) await tx.put('production-shift', shift.id, shift);
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${workDate}T16:00:00Z`));
    try {
      const requestId = `${Date.now()}-e1f039c4-da82-4efa-b5e0-0144415f8f76`;
      const preview = await run('production-shift-test-c-bulk-preview', { hours: 2, requestId, visibleShifts: shifts.map(({ id, revision }) => ({ id, revision })) });
      const confirmed = await run('production-shift-test-c-bulk-confirm', { token: preview.value.token });
      expect(preview.value.advances.map((r: any) => r.id)).toEqual(shifts.map(r => r.id));
      expect(confirmed.value.advanced.map((r: ProductionShift) => r.id)).toEqual(shifts.map(r => r.id));
      const persisted = await store.transaction(async tx => ({ shifts: await tx.list<ProductionShift>('production-shift'), lock: await tx.get('production-shift-test-c-bulk-lock', preview.value.token) }));
      expect(persisted.lock).toBeUndefined();
      expect(persisted.shifts).toHaveLength(30);
      for (const shift of persisted.shifts) {
        expect(shift.revision).toBe(2);
        expect(shift.segments[0].end).toBe(`${workDate}T14:00:00.000Z`);
        expect(shift.segments[1]).toMatchObject({ stage: 'Receiving and Sorting', productId: 'sleeves', end: null });
        expect(shift.history[0]).toMatchObject({ by: manager.id, action: 'test-c-plus-n-bulk', before: { status: 'in_progress' }, after: { segments: shift.segments } });
      }
      if (process.env.ARR_BULK_MEASURE) console.info('Test C', { preview: [preview.queries, preview.ms], confirm: [confirmed.queries, confirmed.ms] });
      expect([preview.queries, confirmed.queries]).toEqual([9, 9]);
    } finally { vi.useRealTimers(); }
  });

  it('starts 30 associates from the latest prior worked shift in a bounded number of SQL round trips', async () => {
    const workDate = '2026-10-05', priorDate = '2026-10-02';
    await store.transaction(async tx => {
      // Keep this scenario independent, including when selected with Vitest -t.
      for (const shift of await tx.list<ProductionShift>('production-shift')) await tx.remove('production-shift', shift.id);
      for (const date of ['2026-09-29', '2026-09-30', priorDate]) {
        for (const operator of crew) {
          const shift = makeShift(operator, date, true);
          await tx.put('production-shift', shift.id, shift);
        }
      }
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${workDate}T16:00:00Z`));
    try {
      const status = await run('production-shift-quick-status', { workDate });
      expect(status.value.day).toMatchObject({ eligible: 30, closeEligible: 0, enabled: true });
      expect(status.value.swing).toMatchObject({ eligible: 0, closeEligible: 0, enabled: false });
      const preview = await run('production-shift-quick-preview', { workDate, shift: 'day' });
      const confirmed = await run('production-shift-quick-confirm', { token: preview.value.token });
      expect(preview.value.sourceDate).toBe(priorDate);
      expect(confirmed.value.skipped).toEqual([]);
      expect(confirmed.value.created.map((r: ProductionShift) => r.operator)).toEqual(crew);
      const persisted = await store.transaction(async tx => ({ shifts: await tx.list<ProductionShift>('production-shift'), lock: await tx.get('production-shift-quick-lock', `${workDate}:day`) }));
      expect(persisted.lock).toBeUndefined();
      const starts = persisted.shifts.filter(shift => shift.workDate === workDate);
      expect(starts).toHaveLength(30);
      for (const shift of starts) {
        expect(shift.revision).toBe(1);
        expect(shift.segments[0]).toMatchObject({ start: `${workDate}T12:00:00.000Z`, stage: 'Packaging', productId: 'sleeves', end: null });
        expect(shift.history[0]).toMatchObject({ action: 'start', by: manager.id, before: null });
      }
      if (process.env.ARR_BULK_MEASURE) console.info('Quick start', { status: [status.queries, status.ms], preview: [preview.queries, preview.ms], confirm: [confirmed.queries, confirmed.ms] });
      expect([status.queries, confirmed.queries]).toEqual([10, 13]);
    } finally { vi.useRealTimers(); }
  });

  it('rechecks same-day and cross-date startup conflicts under the database transaction lock', async () => {
    const [sameDay, otherDay, eligible] = crew;
    const workDate = '2026-10-15', priorDate = '2026-10-13';
    await store.transaction(async tx => {
      for (const shift of await tx.list<ProductionShift>('production-shift')) await tx.remove('production-shift', shift.id);
      for (const operator of [sameDay, otherDay, eligible]) {
        const source = makeShift(operator, priorDate, true);
        await tx.put('production-shift', source.id, source);
      }
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${workDate}T16:00:00Z`));
    try {
      const preview = await run('production-shift-quick-preview', { workDate, shift: 'day' });
      expect(preview.value.starts).toHaveLength(3);
      await store.transaction(async tx => {
        const existing = makeShift(sameDay, workDate, true);
        const openFirst = makeShift(sameDay, '2026-10-14');
        const openSecond = { ...makeShift(otherDay, '2026-10-14'), shift: 'swing', status: 'needs_attention' };
        for (const shift of [existing, openFirst, openSecond]) await tx.put('production-shift', shift.id, shift);
      });
      const confirmed = await run('production-shift-quick-confirm', { token: preview.value.token });
      expect(confirmed.value.created.map((r: ProductionShift) => r.operator)).toEqual([eligible]);
      expect(confirmed.value.skipped).toEqual([
        { username: sameDay, reason: 'A shift already exists for this work date.' },
        { username: otherDay, reason: 'Another shift is still open.' },
      ]);
    } finally { vi.useRealTimers(); }
  });

  it('quick closes the crew in one batch while preserving excluded, other-date, and other-shift queue orders', async () => {
    const workDate = '2026-10-06';
    const excludedOperator = crew.at(-1)!;
    const order = (managerId: string, date: string, shift: string, operators: string[]) => ({ managerId, workDate: date, shift, operators });
    const orders = [order('manager', workDate, 'day', crew), order('other', workDate, 'day', crew.slice(0, -1)),
      order('manager', '2026-10-07', 'day', crew), order('manager', workDate, 'swing', crew)];
    const key = (r: typeof orders[number]) => `${r.managerId}:${r.workDate}:${r.shift}`;
    await store.transaction(async tx => {
      for (const operator of crew) {
        const shift = makeShift(operator, workDate);
        await tx.put('production-shift', shift.id, shift);
      }
      for (const r of orders) await tx.put('production-shift-order', key(r), r);
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${workDate}T23:00:00Z`));
    try {
      const preview = await run('production-shift-quick-close-preview', { workDate, shift: 'day' });
      // Force a database error on the final write, after shifts and orders are updated.
      await db.exec(`CREATE FUNCTION reject_quick_close_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture lock delete failure'; END; $$;
        CREATE TRIGGER reject_quick_close_delete BEFORE DELETE ON tschutes_v2_documents
        FOR EACH ROW WHEN (OLD.kind = 'production-shift-quick-close-lock') EXECUTE FUNCTION reject_quick_close_delete();`);
      try {
        await expect(run('production-shift-quick-close-confirm', { token: preview.value.token, excludedOperators: [excludedOperator] })).rejects.toThrow('fixture lock delete failure');
        await store.transaction(async tx => {
          expect(await tx.get('production-shift-quick-close-lock', `${workDate}:day`)).toMatchObject({ token: preview.value.token });
          for (const operator of crew) expect(await tx.get('production-shift', `${operator}:${workDate}`)).toMatchObject({ status: 'in_progress', revision: 1, history: [] });
          for (const r of orders) expect(await tx.get('production-shift-order', key(r))).toEqual(r);
        });
      } finally {
        await db.exec('DROP TRIGGER reject_quick_close_delete ON tschutes_v2_documents; DROP FUNCTION reject_quick_close_delete();');
      }
      const confirmed = await run('production-shift-quick-close-confirm', { token: preview.value.token, excludedOperators: [excludedOperator] });
      expect(confirmed.value.closed.map((r: ProductionShift) => r.operator)).toEqual(crew.slice(0, -1));
      const persisted = await store.transaction(async tx => ({
        shifts: (await tx.list<ProductionShift>('production-shift')).filter(s => s.workDate === workDate),
        orders: await tx.list<typeof orders[number]>('production-shift-order'),
        lock: await tx.get('production-shift-quick-close-lock', `${workDate}:day`),
      }));
      expect(persisted.lock).toBeUndefined();
      expect(persisted.orders.sort((a, b) => key(a).localeCompare(key(b)))).toEqual([
        { ...orders[0], operators: [excludedOperator] }, orders[2], orders[3],
      ].sort((a, b) => key(a).localeCompare(key(b))));
      for (const shift of persisted.shifts) {
        if (shift.operator === excludedOperator) expect(shift.status).toBe('in_progress');
        else {
          expect(shift).toMatchObject({ revision: 2, status: 'closed' });
          expect(shift.segments[0].end).toBe(`${workDate}T22:30:00.000Z`);
          expect(shift.history[0]).toMatchObject({ action: 'quick-close', by: manager.id, before: { status: 'in_progress' } });
        }
      }
      if (process.env.ARR_BULK_MEASURE) console.info('Quick close', { preview: [preview.queries, preview.ms], confirm: [confirmed.queries, confirmed.ms] });
      expect(confirmed.queries).toBe(12);
    } finally { vi.useRealTimers(); }
  });
});
