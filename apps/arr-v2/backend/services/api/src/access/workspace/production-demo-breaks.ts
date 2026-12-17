import { check, id, now, type User } from './model.js';
import { pacificShiftEnd, pacificShiftStart, productionConfig } from './production-model.js';
import type { WorkspaceTx } from './store.js';

export type DemoBreakSlot = Readonly<{ startMinute: number; endMinute: number }>;
export type DemoBreakSchedule = Readonly<{ revision: number; slots: readonly DemoBreakSlot[] }>;
export type DemoBreakShift = 'day' | 'swing';
export const productionDemoRunKind = 'arr-demo-production-run';
export const demoBreakKinds = ['rest', 'meal', 'rest', 'rest'] as const;
export const defaultDemoBreakSchedule: DemoBreakSchedule = {
  revision: 1,
  slots: [[120, 135], [270, 300], [420, 435], [540, 555]].map(([startMinute, endMinute]) => ({ startMinute, endMinute })),
};
const kind = 'arr-demo-break-schedule';
const minute = 60_000;
const wallClock = new Intl.DateTimeFormat('en-GB', { timeZone: productionConfig.timezone,
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const bounds = (shift: DemoBreakShift) => {
  // Use an ordinary Friday: weekdays (including Friday's overnight Swing) never span a Sunday DST transition.
  const start = new Date(pacificShiftStart('2026-01-02', shift)), end = new Date(pacificShiftEnd('2026-01-02', shift));
  return { start: wallClock.format(start), end: wallClock.format(end), minutes: (end.getTime() - start.getTime()) / minute };
};
const shiftBounds = { day: bounds('day'), swing: bounds('swing') };
const present = (shift: DemoBreakShift, schedule: DemoBreakSchedule) => ({ ...schedule,
  start: shiftBounds[shift].start, end: shiftBounds[shift].end });

export async function readDemoBreakSchedule(tx: WorkspaceTx, shift: DemoBreakShift) {
  return await tx.get<DemoBreakSchedule>(kind, shift) ?? defaultDemoBreakSchedule;
}

export async function productionDemoBreakRoutes(tx: WorkspaceTx, user: User | undefined, route: string, input: any) {
  check(user?.role === 'owner', 'Owner access required.', 403);
  if (route === 'production-demo-breaks-get') return { schedules: {
    day: present('day', await readDemoBreakSchedule(tx, 'day')),
    swing: present('swing', await readDemoBreakSchedule(tx, 'swing')),
  } };
  const shift: unknown = input?.shift;
  check(shift === 'day' || shift === 'swing', 'Choose Day or Swing.');
  const before = await readDemoBreakSchedule(tx, shift);
  check(input.revision === before.revision, 'Break schedule changed. Reload the saved schedule before saving.', 409);
  check(Array.isArray(input.slots) && input.slots.length === demoBreakKinds.length, 'Enter all four scheduled breaks.');
  const { minutes } = shiftBounds[shift];
  let previousEnd = 0;
  const slots = input.slots.map((slot: DemoBreakSlot) => {
    check(slot && Number.isInteger(slot.startMinute) && Number.isInteger(slot.endMinute) &&
      slot.startMinute >= 0 && slot.endMinute > slot.startMinute && slot.endMinute <= minutes,
    'Each break must have a start before its end within the Pacific shift.');
    check(slot.startMinute >= previousEnd, 'Enter breaks in order without overlaps.');
    previousEnd = slot.endMinute;
    return { startMinute: slot.startMinute, endMinute: slot.endMinute };
  });
  const after: DemoBreakSchedule = { revision: before.revision + 1, slots };
  await tx.put(kind, shift, after);
  const event = id();
  await tx.put('production-event', event, { id: event, at: now(), by: user.username, actorId: user.id,
    action: 'demo break schedule changed', shift, before, after });
  return { schedule: present(shift, after) };
}
