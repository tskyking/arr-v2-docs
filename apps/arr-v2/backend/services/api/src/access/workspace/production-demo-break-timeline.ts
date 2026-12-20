import { productionDemoRunKind, type DemoBreakSchedule } from './production-demo-breaks.js';
import { demoBreakRanges, demoShiftWindow, type DemoBreakRange } from './production-demo-planning.js';
import { productionDemoWeekendWindow } from './production-demo-weekend-window.js';
import type { ProductionDemoApproval } from './production-demo-adapter.js';
import type { ProductionShift } from './production-shifts.js';
import type { WorkspaceTx } from './store.js';

type BreakRun = {
  approval: ProductionDemoApproval;
  owned: Record<string, { id: string; openedAt: string }>;
  breakSchedule?: DemoBreakSchedule;
  weekend?: Record<string, string>;
};

/** A read-only annotation, never a new event or a claim about actual rest taken. */
export async function simulatedStationBreaks(tx: WorkspaceTx, row: ProductionShift, now: number) {
  if (!/^person-(?:[1-9]|[12]\d|30)$/.test(row.operator) || row.username !== row.operator ||
      (row.shift !== 'day' && row.shift !== 'swing')) return [];
  const first = row.history[0];
  const scheduledStart = first?.action === 'start' && first.by === 'arr-demo-shift-automation' &&
    first.role === 'service' && first.automation?.source === 'fictional_demo_automation';
  // Manual rows can only have scheduler breaks after the explicit, pinned handoff.
  if (!scheduledStart && first?.action !== 'start') return [];
  const run = await tx.get<BreakRun>(productionDemoRunKind, `${row.workDate}:${row.shift}`);
  if (!run || run.approval.scope !== 'approved_fictional_arr' || run.approval.workDate !== row.workDate ||
      run.approval.shift !== row.shift || !run.approval.roster.some(v => v.operatorId === row.operator)) return [];
  const entry = run.owned[row.operator];
  const pinnedHandoff = run.approval.handoff?.records.some(v => v.id === row.id && v.operatorId === row.operator);
  // Project historical ownership independently of current opening eligibility, retaining exact exception pins.
  if (run.weekend && run.weekend[row.operator] !== row.id) return [];
  const window = run.weekend ? productionDemoWeekendWindow(row.workDate, row.shift) : demoShiftWindow(row.workDate, row.shift, 'seven-day');
  if (!window || (entry && entry.id !== row.id) ||
      (run.approval.handoff ? !pinnedHandoff : !scheduledStart || first.automation.effectiveAt !== window.start)) return [];

  // The legacy catch-up start is backdated; counting and display both exclude the time before it actually opened.
  const openedAt = Date.parse(entry?.openedAt ?? (run.approval.startup ? first.at : window.start));
  const cutoff = Date.parse(window.end);
  const ranges = demoBreakRanges({ ...window, breakSchedule: run.breakSchedule });
  const annotations: (DemoBreakRange & { segmentId: string })[] = [];
  for (const segment of row.segments) {
    if (segment.kind !== 'production') continue;
    for (const { start, end, kind } of ranges) {
      const from = Math.max(Date.parse(segment.start), openedAt, Date.parse(start));
      const to = Math.min(segment.end === null ? cutoff : Date.parse(segment.end), cutoff, Date.parse(end));
      // Half-open clipped parts cannot double-count a station boundary; don't show future times on open shifts.
      if (from < to && to <= now) annotations.push({ segmentId: segment.id, kind,
        start: new Date(from).toISOString(), end: new Date(to).toISOString() });
    }
  }
  return annotations;
}
