import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { demoShiftWindow } from '../workspace/production-demo-planning.js';
import {
  createDemoRefresher, demoRefresherKind, demoRefresherShiftKind, type DemoRefresherShift,
} from '../workspace/production-demo-refresher.js';
import { WorkspaceStore } from '../workspace/store.js';

const date = '2026-10-09';
const at = (time: string, day = date) => `${day}T${time}:00.000Z`;
const assignment = { product: 'Sleeves', productId: 'sleeves', stage: 'Packaging', station: 'P1' };
const dayKey = `${date}:day`;
const shiftId = (n: number, day = date, shift = 'day') => `${day}:${shift}:person-${n}`;

let db: PGlite, store: WorkspaceStore, clock: string;
let refresher: ReturnType<typeof createDemoRefresher>;
async function seedCrew(count = 10, day = date, shift: 'day' | 'swing' = 'day') {
  await store.transaction(async tx => {
    for (let n = 1; n <= count; n++) {
      const id = shiftId(n, day, shift);
      const row: DemoRefresherShift = {
        id, source: 'fictional_fixture', operator: `person-${n}`, workDate: day, shift,
        revision: 1, status: 'in_progress', segments: [{
          id: `${id}:initial`, kind: 'production', assignment, start: demoShiftWindow(day, shift, 'seven-day')!.start,
          end: null, gatePasses: 7,
        }],
      };
      await tx.put(demoRefresherShiftKind, id, row);
    }
  });
}
const schedule = (time = '15:30') => refresher.schedule(date, 'day', new Date(at(time)));
const advance = (time: string, day = date) => {
  clock = at(time, day);
  return refresher.advance(date, 'day');
};
const readShift = (id = shiftId(1)) => store.transaction(tx => tx.get<DemoRefresherShift>(demoRefresherShiftKind, id));
const readRun = () => store.transaction(tx => tx.get(demoRefresherKind, dayKey));

beforeEach(async () => {
  db = new PGlite();
  const query = async (sql: string, args?: unknown[]) => {
    if (sql.includes('CREATE TABLE') && !args) { await db.exec(sql); return { rows: [] }; }
    return db.query(sql, args);
  };
  store = new WorkspaceStore({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool);
  clock = at('15:00');
  refresher = createDemoRefresher(store, () => new Date(clock));
});
afterEach(async () => { await db.close(); });

describe('local fictional ARR refresher', () => {
  it('schedules and advances a Sunday fixture only with the seven-day calendar', async () => {
    const sunday = '2026-10-11';
    await seedCrew(10, sunday);
    clock = at('15:00', sunday);
    const target = new Date(at('15:30', sunday));
    expect(await refresher.schedule(sunday, 'day', target)).toBeNull();
    const weekend = createDemoRefresher(store, () => new Date(clock), 'seven-day');
    expect(await weekend.schedule(sunday, 'day', target)).toMatchObject({ workDate: sunday });
    clock = at('15:30', sunday);
    await weekend.advance(sunday, 'day');
    clock = at('16:00', sunday);
    expect(await weekend.advance(sunday, 'day')).toMatchObject({ trainees: [{ status: 'completed' }] });
    expect((await readShift(shiftId(1, sunday)))?.revision).toBe(3);
  });
  it('durably records a simulated Supervisor sign-off and resumes the same assignment', async () => {
    await seedCrew();
    const planned = await schedule();
    expect(planned?.trainees.map(t => t.operator)).toEqual(['person-1']);
    await advance('15:32');
    const during = (await readShift())!;
    expect(during.segments).toMatchObject([
      { kind: 'production', end: at('15:32'), gatePasses: 7 },
      { kind: 'training', assignment, start: at('15:32'), end: null },
    ]);
    expect(during.segments[1]).not.toHaveProperty('gatePasses');
    expect((await readRun()).trainees[0]).not.toHaveProperty('completion');
    await advance('16:01');
    expect(await readShift()).toEqual(during);
    await advance('16:04');
    const saved = (await readShift())!;
    expect(saved.revision).toBe(3);
    expect(saved.segments.slice(1)).toMatchObject([
      { kind: 'training', assignment, start: at('15:32'), end: at('16:02') },
      { kind: 'production', assignment, start: at('16:02'), end: null },
    ]);
    expect((await readRun()).trainees[0]).toMatchObject({
      status: 'completed', scheduledStartAt: at('15:30'), scheduledEndAt: at('16:00'),
      actualStartedAt: at('15:32'), actualCompletedAt: at('16:04'), effectiveEndAt: at('16:02'),
      completion: {
        kind: 'simulated_supervisor_sign_off', actor: 'arr-demo-refresher-automation',
        source: 'fictional_demo_automation', simulated: true,
        note: expect.stringMatching(/simulated.*refresher/i),
      },
    });
    expect(await readRun()).toMatchObject({ actualScheduledAt: at('15:00'),
      actor: 'arr-demo-refresher-automation', source: 'fictional_demo_automation' });
  });

  it('rotates one trainee per ten eligible fictional workers independently per shift', async () => {
    const monday = '2026-10-12';
    for (const day of [date, monday]) await seedCrew(20, day);
    await seedCrew(19, monday, 'swing');
    await store.transaction(async tx => {
      const nine = shiftId(9, monday, 'swing');
      const example = await tx.get<DemoRefresherShift>(demoRefresherShiftKind, nine);
      await tx.put(demoRefresherShiftKind, 'not-fictional', { ...example, id: 'not-fictional', operator: 'staff' });
      await tx.put(demoRefresherShiftKind, 'not-fixture', { ...example, id: 'not-fixture', operator: 'person-20', source: 'manual' });
      await tx.put('production-shift', 'ordinary', { ...example, id: 'ordinary', operator: 'person-21' });
    });

    expect((await schedule())?.trainees.map(t => t.operator)).toEqual(['person-1', 'person-2']);
    clock = at('15:00', monday);
    expect((await refresher.schedule(monday, 'day', new Date(at('15:30', monday))))?.trainees.map(t => t.operator))
      .toEqual(['person-3', 'person-4']);
    expect((await refresher.schedule(monday, 'swing', new Date(at('23:00', monday))))?.trainees.map(t => t.operator))
      .toEqual(['person-1']);
  });

  it('keeps ordinary shifts and readiness untouched when scheduling and advancing are retried', async () => {
    await seedCrew();
    const ordinary = { ...(await readShift()), readiness: { approved: true }, history: [{ by: 'manual' }] };
    await store.transaction(tx => tx.put('production-shift', shiftId(1), ordinary));
    const original = await schedule();
    expect(await schedule('15:45')).toEqual(original);
    expect(await advance('15:29')).toEqual(original);
    const training = await advance('15:30');
    expect(await advance('15:40')).toEqual(training);
    expect((await readShift())?.revision).toBe(2);
    const completed = await advance('16:00');
    const row = await readShift();
    expect(await advance('16:05')).toEqual(completed);
    expect(await schedule()).toEqual(completed);
    expect(await readShift()).toEqual(row);
    expect(await store.transaction(tx => tx.get('production-shift', shiftId(1)))).toEqual(ordinary);
    expect((await store.transaction(tx => tx.productionShiftPresence(date, date, [], false))).map(row => row.id))
      .toEqual([shiftId(1)]);
    expect((await db.query<{kind: string}>('SELECT DISTINCT kind FROM tschutes_v2_documents ORDER BY kind')).rows.map(r => r.kind))
      .toEqual([demoRefresherShiftKind, demoRefresherKind, 'production-shift']);
  });

  it.each(['revision before start', 'revision during training', 'assignment during training', 'closed during training'])(
    'preserves a manual change: %s', async scenario => {
      await seedCrew();
      await schedule();
      const starting = scenario === 'revision before start';
      if (!starting) await advance('15:30');
      const edited = (await readShift())!;
      if (scenario === 'assignment during training') {
        // A changed assignment is independently checked even when the upstream writer did not bump revision.
        edited.segments.at(-1)!.assignment = { ...assignment, station: 'P2' };
      } else if (scenario === 'closed during training') {
        edited.status = 'closed';
        edited.segments.at(-1)!.end = at('15:45');
      } else {
        edited.revision++;
      }
      await store.transaction(tx => tx.put(demoRefresherShiftKind, edited.id, edited));
      const result = await advance(starting ? '15:30' : '16:00');
      expect(result?.trainees[0]).toMatchObject({ status: 'superseded' });
      expect(result?.trainees[0]).not.toHaveProperty('completion');
      expect(await readShift()).toEqual(edited);
    },
  );

  it('rejects planned overlap and misses a late start that cannot return before a break', async () => {
    await seedCrew();
    expect(await schedule('16:01')).toBeNull(); // Overlaps the 16:30Z meal.
    expect(await schedule('16:59')).toBeNull(); // Starts during the meal.
    expect(await schedule('22:00')).toBeNull(); // Ends at the 22:30Z Day cutoff.
    expect(await readRun()).toBeUndefined();
    await schedule();
    const original = await readShift();
    expect((await advance('16:00'))?.trainees[0]).toMatchObject({ status: 'missed' });
    expect(await readShift()).toEqual(original);
  });

  it('does not replay a refresher after its scheduled slot has expired', async () => {
    await seedCrew();
    clock = at('14:16');
    expect(await schedule('14:15')).toBeNull();
    clock = at('14:15');
    expect(await schedule('14:15')).not.toBeNull();
    const original = await readShift();
    expect((await advance('14:45'))?.trainees[0]).toMatchObject({ status: 'missed' });
    expect(await readShift()).toEqual(original);
  });

  it('does not return a standalone fixture after Swing cutoff without an atomic close', async () => {
    const shift = 'swing', nextDay = '2026-10-10';
    await seedCrew(10, date, shift);
    expect(await refresher.schedule(date, shift, new Date(at('08:20', nextDay)))).not.toBeNull();
    clock = at('08:20', nextDay);
    expect((await refresher.advance(date, shift))?.trainees[0].status).toBe('training');
    clock = at('09:00', nextDay);
    const result = await refresher.advance(date, shift);
    expect(result?.trainees[0]).toMatchObject({ status: 'interrupted', actualStoppedAt: clock });
    expect(result?.trainees[0]).not.toHaveProperty('completion');
    const saved = await readShift(shiftId(1, date, shift));
    expect(saved).toMatchObject({ status: 'paused', segments: [{ kind: 'production' }, { kind: 'training' }] });
    expect(saved?.segments.at(-1)?.end).not.toBeNull();
  });

  it('completes at the owned training due time when processing arrives during meal', async () => {
    await seedCrew();
    await schedule();
    await advance('15:30');
    expect((await advance('16:40'))?.trainees[0]).toMatchObject({
      status: 'completed', effectiveEndAt: at('16:00'), actualCompletedAt: at('16:40'),
      completion: { simulated: true },
    });
    expect((await readShift())?.segments.slice(1)).toMatchObject([
      { kind: 'training', end: at('16:00') },
      { kind: 'production', start: at('16:00'), end: null, assignment },
    ]);
  });

  it('rolls back the return when durable completion-note persistence fails', async () => {
    await seedCrew();
    await schedule();
    await advance('15:30');
    const original = await readShift();
    const training = await readRun();
    await db.exec(`CREATE FUNCTION reject_demo_completion() RETURNS trigger AS $$
      BEGIN
        IF NEW.kind = '${demoRefresherKind}' AND NEW.data #>> '{trainees,0,status}' = 'completed' THEN
          RAISE EXCEPTION 'injected completion failure';
        END IF;
        RETURN NEW;
      END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER demo_completion_failure BEFORE UPDATE ON tschutes_v2_documents
      FOR EACH ROW EXECUTE FUNCTION reject_demo_completion();`);
    await expect(advance('16:00')).rejects.toThrow('injected completion failure');
    expect(await readShift()).toEqual(original);
    expect(await readRun()).toEqual(training);
    await db.exec('DROP TRIGGER demo_completion_failure ON tschutes_v2_documents');
    await advance('16:05');
    expect((await readShift())?.segments.at(-1)).toMatchObject({ kind: 'production', assignment });
    expect((await readRun()).trainees[0].completion.note).toMatch(/original assignment resumed/);
  });
});
