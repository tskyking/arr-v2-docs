import type { DemoShift, DemoShiftWindow } from './production-demo-planning.js';
import { pacificShiftEnd, pacificShiftStart } from './production-model.js';

export const weekendWorkDates = ['2026-12-19', '2026-12-20'] as const;
export const weekendShifts = ['day', 'swing'] as const;

// Explicit exception; never changes what the recurring planner considers a working day.
export function productionDemoWeekendWindow(workDate: string, shift: DemoShift): DemoShiftWindow | null {
  if (!weekendWorkDates.some(day => day === workDate) || !weekendShifts.includes(shift)) return null;
  return { workDate, shift, start: new Date(pacificShiftStart(workDate, shift)).toISOString(),
    end: new Date(pacificShiftEnd(workDate, shift)).toISOString() };
}
