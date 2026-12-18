import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { chromium, type BrowserContext } from '@playwright/test';
import { expect, it } from 'vitest';

const executablePath = [process.env.CHROME_PATH, chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome'].find((value): value is string => !!value && existsSync(value));
const browserIt = executablePath ? it : it.skip;
const defaults = [{ startMinute: 120, endMinute: 135 }, { startMinute: 270, endMinute: 300 },
  { startMinute: 420, endMinute: 435 }, { startMinute: 540, endMinute: 555 }];
const date = (value: string) => `2026-12-16T${value}:00.000Z`;
const segment = (id: string, stage: string, start: string, end: string | null) =>
  ({ id, stage, start: date(start), end: end && date(end), kind: 'production', product: 'Fictional product' });
const shift = (id: string, status: string, operator: string, end: string | null, simulatedBreaks?: unknown[]) => ({
  id, status, operator, username: operator, revision: 1, workDate: '2026-12-16', shift: 'day', team: 'Team A', segments: [
    segment(`${id}-1`, 'Inspection', '14:00', '15:10'), segment(`${id}-2`, 'Packaging', '15:10', end),
  ], simulatedBreaks, data: {}, history: [], shares: {}, readiness: null,
});
const rest = (segmentId: string, start: string, end: string) => ({ segmentId, kind: 'rest', start: date(start), end: date(end) });
const overnight = '2026-12-17T';
const closed = shift('closed', 'closed', 'person-2', '23:00', [rest('closed-2', '17:30', '18:00'),
  rest('closed-2', '19:55', '20:05'), { segmentId: 'closed-3', kind: 'rest', start: overnight + '07:55:00.000Z', end: overnight + '08:05:00.000Z' }]);
closed.segments.push({ ...segment('closed-3', 'Sorting', '23:00', null), end: overnight + '09:00:00.000Z' });
const manual = shift('manual', 'in_progress', 'person-3', null);
manual.segments[0].kind = 'training';
const shifts = [shift('live', 'in_progress', 'person-1', null, [rest('live-1', '15:00', '15:10'), rest('live-2', '15:10', '15:15')]),
  closed, manual];
const file = (name: string) => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8');

async function fixture(context: BrowserContext, role: 'admin' | 'owner') {
  const [html, css, qr, js] = await Promise.all(['production.html', 'production.css', 'station-qr.js', 'production.js'].map(file));
  const page = await context.newPage();
  page.setDefaultTimeout(4500);
  const user = { id: `test-${role}`, role, username: `fictional-${role}`, forms: ['arr'], active: true };
  const initial = { day: { start: '05:00', end: '15:30', revision: 1, slots: defaults },
    swing: { start: '15:00', end: '02:00', revision: 1, slots: defaults } };
  let schedules = structuredClone(initial);
  let malformedReplyFor: 'day' | 'swing' | undefined;
  const requests: { name: string; input: any }[] = [];
  await page.route('https://arr.test/v2/*', async route => {
    const name = route.request().url().split('/').at(-1)!, input = JSON.parse(route.request().postData() || '{}');
    requests.push({ name, input });
    if (name === 'production-catalog') return route.fulfill({ json: { user, config: { teams: ['Team A'] },
      operators: shifts.map(s => ({ id: s.operator, username: s.username, active: true })), products: [], forms: [] } });
    if (name === 'production-settings-get') return route.fulfill({ json: { settings: { revision: 1, teams: ['Team A'] }, staff: [] } });
    if (name === 'production-shift-list' || name === 'production-shift-presence') return route.fulfill({ json: { shifts, readiness: [] } });
    if (name === 'production-shift-detail') return route.fulfill({ json: { shift: shifts.find(v => v.id === input.id) } });
    if (name === 'production-demo-breaks-get') return route.fulfill({ json: { schedules } });
    if (name === 'production-demo-breaks-save') {
      const key: 'day' | 'swing' = input.shift;
      if (input.revision !== schedules[key].revision) return route.fulfill({ status: 409, json: { error: 'Break schedule changed. Reload the saved schedule before saving.' } });
      schedules[key] = { ...schedules[key], slots: input.slots, revision: input.revision + 1 };
      if (malformedReplyFor === key) {
        malformedReplyFor = undefined;
        return route.fulfill({ json: { schedule: { ...schedules[key], slots: { ...input.slots, length: input.slots.length } } } });
      }
      return route.fulfill({ json: { schedule: schedules[key] } });
    }
    return route.fulfill({ json: {} });
  });
  await page.route('https://arr.test/', route => route.fulfill({ contentType: 'text/html',
    body: html.replace(/<script\b[^>]*><\/script>/g, '').replace(/<link rel="stylesheet"[^>]*>/, `<style>${css}</style>`) }));
  await page.goto('https://arr.test/');
  await page.addScriptTag({ content: qr });
  await page.addScriptTag({ content: js });
  return { page, requests, malformReplyFor: (shift: 'day' | 'swing') => { malformedReplyFor = shift; },
    stale: () => { schedules = { ...schedules, day: { ...schedules.day, revision: schedules.day.revision + 1 } }; } };
}

const visibleTiming = (element: Element) => {
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll('.sr-only, [aria-hidden=true]').forEach(child => child.remove());
  return copy.textContent;
};

browserIt('renders compact elapsed breaks between the start and end of each matching station', async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const { page } = await fixture(await browser.newContext({ reducedMotion: 'reduce' }), 'owner');
    await page.locator('[data-shift=live]').click();
    const live = page.locator('#shift-live');
    const breakLines = live.locator('.simulated-station-break');
    const timings = live.locator('.shift-timeline summary > small');
    await expect.poll(() => timings.evaluateAll(elements => elements.map(el => el.textContent))).toHaveLength(2);
    expect.soft(await Promise.all((await breakLines.all()).map(breakLine => breakLine.evaluate(visibleTiming)))).toEqual([
      '(Break (sim): 7:00–7:10 AM)', '(Break (sim): 7:10–7:15 AM)',
    ]);
    expect.soft(await Promise.all((await timings.all()).map(row => row.evaluate(visibleTiming)))).toEqual([
      expect.stringMatching(/^Dec 16, 6:00 AM PT — \(Break \(sim\): 7:00–7:10 AM\) — Dec 16, 7:10 AM PT · · /),
      expect.stringMatching(/^Dec 16, 7:10 AM PT — \(Break \(sim\): 7:10–7:15 AM\) — Now · · /),
    ]);
    const accessibleTiming = await timings.first().ariaSnapshot();
    expect.soft(accessibleTiming.match(/\bsim(?:ulated)?\b/g)).toEqual(['sim']);
    const breakTypography = [];
    for (const mode of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: mode });
      const contrast = await breakLines.first().evaluate(el => {
        const rgb = (color: string) => color.match(/\d+/g)!.map(Number);
        const luminance = (values: number[]) => values.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          .reduce((total, v, i) => total + v * [0.2126, 0.7152, 0.0722][i], 0);
        const style = getComputedStyle(el), text = rgb(style.color);
        let surface = el;
        while (getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)' && surface.parentElement) surface = surface.parentElement;
        const background = rgb(getComputedStyle(surface).backgroundColor);
        const a = luminance(text), b = luminance(background);
        return { red: text[0] > text[1] && text[0] > text[2], ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          display: style.display, background: style.backgroundColor, fontSize: parseFloat(style.fontSize),
          weights: [el, ...el.querySelectorAll('time')].map(node => Number(getComputedStyle(node).fontWeight)),
          stationFontSize: parseFloat(getComputedStyle(el.closest('li')!.querySelector('strong')!).fontSize) };
      });
      expect(contrast.red).toBe(true);
      expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
      expect(contrast.display).toBe('inline');
      expect(contrast.background).toBe('rgba(0, 0, 0, 0)');
      expect(contrast.fontSize).toBeLessThan(contrast.stationFontSize);
      expect.soft(contrast.weights).toEqual([400, 400, 400]);
      breakTypography.push(contrast);
    }
    await page.locator('[data-shift=manual]').click();
    await page.locator('#shift-manual .shift-timeline').waitFor();
    expect(await page.locator('#shift-manual .simulated-station-break').count()).toBe(0);
    const trainingTypography = await page.locator('#shift-manual .segment-training').evaluate(el => {
      const style = getComputedStyle(el);
      return { size: parseFloat(style.fontSize), weight: Number(style.fontWeight) };
    });
    for (const { fontSize, weights } of breakTypography) {
      expect.soft(fontSize).toBeLessThanOrEqual(trainingTypography.size);
      for (const weight of weights) expect.soft(weight).toBeLessThanOrEqual(trainingTypography.weight);
    }
    expect(await page.locator('#shift-manual .shift-timeline summary > small').last().evaluate(visibleTiming)).toMatch(/^Dec 16, 7:10 AM PT — Now · · /);
    await page.getByRole('checkbox', { name: 'Hide closed' }).uncheck();
    await page.locator('[data-shift=closed]').click();
    expect(await page.locator('#shift-closed .shift-timeline summary > small').nth(1).evaluate(visibleTiming))
      .toMatch(/^Dec 16, 7:10 AM PT — \(Break \(sim\): 9:30–10:00 AM\) — \(Break \(sim\): 11:55 AM–12:05 PM\) — Dec 16, 3:00 PM PT · · /);
  } finally { await browser.close(); }
}, 20000);

browserIt('keeps both meridiems across noon and midnight as archived timing wraps on a phone', async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const { page } = await fixture(await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 320, height: 800 } }), 'owner');
    await page.getByRole('checkbox', { name: 'Hide closed' }).uncheck();
    await page.locator('[data-shift=closed]').click();
    const timings = page.locator('#shift-closed .shift-timeline summary > small');
    const noon = timings.nth(1), midnight = timings.nth(2);
    expect(await noon.evaluate(visibleTiming)).toContain('(Break (sim): 11:55 AM–12:05 PM)');
    expect(await midnight.evaluate(visibleTiming)).toMatch(/^Dec 16, 3:00 PM PT — \(Break \(sim\): 11:55 PM–12:05 AM\) — Dec 17, 1:00 AM PT · · /);
    expect(await midnight.locator('time').evaluateAll(elements => elements.map(el => el.getAttribute('datetime'))))
      .toEqual([overnight + '07:55:00.000Z', overnight + '08:05:00.000Z']);
    for (const timing of [noon, midnight]) {
      const layout = await timing.evaluate(el => {
        const range = document.createRange();
        const row = el.closest('li')!.getBoundingClientRect();
        const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
          acceptNode: node => node.parentElement!.closest('.sr-only') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        });
        const fragments: DOMRect[] = [];
        while (text.nextNode()) {
          range.selectNodeContents(text.currentNode);
          fragments.push(...Array.from(range.getClientRects()));
        }
        return { wraps: fragments.some(rect => rect.top >= fragments[0].bottom),
          overflow: fragments.filter(rect => rect.left < row.left || rect.right > Math.min(row.right, innerWidth))
            .map(rect => ({ left: rect.left, right: rect.right, rowLeft: row.left, rowRight: row.right, viewport: innerWidth })) };
      });
      expect(layout).toEqual({ wraps: true, overflow: [] });
    }
  } finally { await browser.close(); }
}, 20000);

browserIt('lets only Owner edit separate Pacific schedules, preserves drafts and reloads a stale revision', async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const { page, requests, stale, malformReplyFor } = await fixture(await browser.newContext(), 'owner');
    await page.getByRole('button', { name: 'Administration' }).click();
    await page.getByText('Fictional demo break schedules', { exact: true }).click();
    const day = page.locator('[data-break-shift=day]'), swing = page.locator('[data-break-shift=swing]');
    const dayStart = day.getByLabel('Break 1 start'), swingStart = swing.getByLabel('Break 1 start');
    expect(await dayStart.inputValue()).toBe('07:00');
    expect(await swingStart.inputValue()).toBe('17:00');
    expect(await swing.getByLabel('Break 4 end').inputValue()).toBe('00:15');
    await dayStart.fill('06:55');
    await swingStart.fill('17:05');
    expect(requests.filter(v => v.name === 'production-demo-breaks-save')).toHaveLength(0);
    await day.getByRole('button', { name: 'Save Day schedule' }).click();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Saved');
    expect(requests.filter(v => v.name === 'production-demo-breaks-save').map(v => v.input)).toEqual([
      { shift: 'day', revision: 1, slots: [{ startMinute: 115, endMinute: 135 }, ...defaults.slice(1)] },
    ]);
    expect(await swingStart.inputValue()).toBe('17:05');
    stale();
    await dayStart.fill('06:50');
    await day.getByRole('button', { name: 'Save Day schedule' }).click();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Reload the saved schedule');
    expect(await dayStart.inputValue()).toBe('06:50');
    page.once('dialog', dialog => { void dialog.accept(); });
    await day.getByRole('button', { name: 'Reload Day schedule' }).click();
    await expect.poll(() => day.getByLabel('Break 1 start').inputValue()).toBe('06:55');
    expect(await swingStart.inputValue()).toBe('17:05');
    await swing.getByLabel('Break 4 end').fill('00:25');
    malformReplyFor('swing');
    await swing.getByRole('button', { name: 'Save Swing schedule' }).click();
    await expect.poll(() => swing.getByRole('status').textContent()).toContain('Could not verify the save');
    expect(requests.filter(v => v.name === 'production-demo-breaks-save').at(-1)?.input).toEqual({
      shift: 'swing', revision: 1, slots: [{ startMinute: 125, endMinute: 135 }, ...defaults.slice(1, 3), { startMinute: 540, endMinute: 565 }],
    });
    expect(await swingStart.inputValue()).toBe('17:05');
    expect(await swing.getByRole('button', { name: 'Save Swing schedule' }).isDisabled()).toBe(true);
    expect(await day.getByRole('button', { name: 'Save Day schedule' }).isEnabled()).toBe(true);
    await dayStart.fill('06:50');
    await day.getByRole('button', { name: 'Save Day schedule' }).click();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Saved');
    expect(await swing.getByRole('button', { name: 'Save Swing schedule' }).isDisabled()).toBe(true);
    expect(await swing.getByRole('status').textContent()).toContain('Could not verify the save');
    page.once('dialog', dialog => { void dialog.accept(); });
    await swing.getByRole('button', { name: 'Reload Swing schedule' }).click();
    await expect.poll(() => swing.getByRole('status').textContent()).toBe('');
    expect(await swing.getByLabel('Break 4 end').inputValue()).toBe('00:25');
    const admin = await fixture(await browser.newContext(), 'admin');
    await admin.page.getByRole('button', { name: 'Administration' }).click();
    await admin.page.locator('#crew-form').waitFor({ state: 'attached' });
    expect(await admin.page.getByText('Fictional demo break schedules', { exact: true }).count()).toBe(0);
    expect(admin.requests.some(v => v.name.startsWith('production-demo-breaks'))).toBe(false);
  } finally { await browser.close(); }
}, 20000);

async function deferRoute(page: Awaited<ReturnType<typeof fixture>>['page'], name: string, held: Promise<void>,
  shouldHold: (body: { shift?: string }) => boolean = () => true) {
  let intercepted!: () => void;
  const inFlight = new Promise<void>(resolve => { intercepted = resolve; });
  await page.route(`https://arr.test/v2/${name}`, async route => {
    if (shouldHold(JSON.parse(route.request().postData() || '{}'))) { intercepted(); await held; }
    await route.fallback();
  });
  return { inFlight };
}

const deferDaySave = (page: Awaited<ReturnType<typeof fixture>>['page'], held: Promise<void>) =>
  deferRoute(page, 'production-demo-breaks-save', held, body => body.shift === 'day');

browserIt('keeps both break schedules editable but blocks save and reload until Administration finishes loading', async () => {
  const browser = await chromium.launch({ executablePath });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, requests } = await fixture(await browser.newContext(), 'owner');
    const { inFlight } = await deferRoute(page, 'production-settings-get', held);
    await page.getByRole('button', { name: 'Administration' }).click();
    await inFlight;
    await page.getByText('Fictional demo break schedules', { exact: true }).click();
    const day = page.locator('[data-break-shift=day]'), swing = page.locator('[data-break-shift=swing]');
    await day.getByLabel('Break 1 start').fill('06:55');
    await swing.getByLabel('Break 1 start').fill('17:05');
    const buttons = page.getByRole('button', { name: /^(Save|Reload) (Day|Swing) schedule$/ });
    expect(await buttons.count()).toBe(4);
    const saveDay = day.getByRole('button', { name: 'Save Day schedule' });
    expect(await saveDay.isDisabled()).toBe(true);
    const pending = page.getByRole('status').filter({ hasText: 'Wait before saving or reloading either schedule' });
    expect(await pending.isVisible()).toBe(true);
    for (const button of await buttons.all()) {
      expect(await button.isDisabled()).toBe(true);
      await button.evaluate((element: HTMLButtonElement) => element.click());
    }
    const breakRequests = () => requests.filter(v => v.name.startsWith('production-demo-breaks-'));
    expect(breakRequests().map(v => v.name)).toEqual(['production-demo-breaks-get']);
    release();
    await expect.poll(() => saveDay.isEnabled()).toBe(true);
    expect(await pending.count()).toBe(0);
    for (const button of await buttons.all()) expect(await button.isEnabled()).toBe(true);
    expect(await day.getByLabel('Break 1 start').inputValue()).toBe('06:55');
    expect(await swing.getByLabel('Break 1 start').inputValue()).toBe('17:05');
    await saveDay.click();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Saved');
    expect(breakRequests().slice(1)).toEqual([{ name: 'production-demo-breaks-save',
      input: { shift: 'day', revision: 1, slots: [{ startMinute: 115, endMinute: 135 }, ...defaults.slice(1)] } }]);
    expect(await swing.getByLabel('Break 1 start').inputValue()).toBe('17:05');
  } finally { release(); await browser.close(); }
}, 15000);

browserIt('blocks mounted break actions during another workspace operation without lifting a stale save lock', async () => {
  const browser = await chromium.launch({ executablePath });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let releaseReload!: () => void;
  const reloadHeld = new Promise<void>(resolve => { releaseReload = resolve; });
  try {
    const { page, stale } = await fixture(await browser.newContext(), 'owner');
    const { inFlight } = await deferRoute(page, 'production-form-admin', held);
    await page.getByRole('button', { name: 'Administration' }).click();
    await page.getByText('Fictional demo break schedules', { exact: true }).click();
    const day = page.locator('[data-break-shift=day]'), swing = page.locator('[data-break-shift=swing]');
    stale();
    await day.getByLabel('Break 1 start').fill('06:55');
    const saveDay = day.getByRole('button', { name: 'Save Day schedule' });
    const reloadDay = day.getByRole('button', { name: 'Reload Day schedule' });
    await saveDay.click();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Reload the saved schedule');
    await page.locator('summary').filter({ hasText: 'Form definitions' }).click();
    await page.getByRole('button', { name: 'Edit ARR', exact: true }).click();
    await inFlight;
    const buttons = page.getByRole('button', { name: /^(Save|Reload) (Day|Swing) schedule$/ });
    for (const button of await buttons.all()) expect(await button.isDisabled()).toBe(true);
    await swing.getByLabel('Break 1 start').fill('17:05');
    release();
    await expect.poll(() => reloadDay.isEnabled()).toBe(true);
    expect(await saveDay.isDisabled()).toBe(true);
    expect(await day.getByRole('status').textContent()).toContain('Reload the saved schedule');
    expect(await swing.getByRole('button', { name: 'Save Swing schedule' }).isEnabled()).toBe(true);
    const reload = await deferRoute(page, 'production-demo-breaks-get', reloadHeld);
    page.once('dialog', dialog => { void dialog.accept(); });
    await reloadDay.click();
    await reload.inFlight;
    for (const button of await buttons.all()) expect(await button.isDisabled()).toBe(true);
    expect(await page.getByRole('status').filter({ hasText: 'Reloading Day schedule' }).isVisible()).toBe(true);
    releaseReload();
    await expect.poll(() => day.getByLabel('Break 1 start').inputValue()).toBe('07:00');
    expect(await saveDay.isEnabled()).toBe(true);
    expect(await swing.getByLabel('Break 1 start').inputValue()).toBe('17:05');
  } finally { release(); releaseReload(); await browser.close(); }
}, 15000);

browserIt('disables both saves until the pending Day response settles', async () => {
  const browser = await chromium.launch({ executablePath });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, requests } = await fixture(await browser.newContext(), 'owner');
    const { inFlight } = await deferDaySave(page, held);
    await page.getByRole('button', { name: 'Administration' }).click();
    await page.getByText('Fictional demo break schedules', { exact: true }).click();
    const day = page.locator('[data-break-shift=day]'), swing = page.locator('[data-break-shift=swing]');
    const dayStart = day.getByLabel('Break 1 start'), swingStart = swing.getByLabel('Break 1 start');
    const saveDay = day.getByRole('button', { name: 'Save Day schedule' });
    const saveSwing = swing.getByRole('button', { name: 'Save Swing schedule' });
    await dayStart.fill('06:55');
    await swingStart.fill('17:05');
    await saveDay.click();
    await inFlight;
    expect(await saveDay.isDisabled()).toBe(true);
    expect(await saveSwing.isDisabled()).toBe(true);
    expect(await saveSwing.evaluate(button => Number(getComputedStyle(button).opacity))).toBeLessThan(1);
    const pending = page.getByRole('status').filter({ hasText: 'Saving Day schedule' });
    expect(await pending.textContent()).toContain('Wait before saving either schedule');
    expect(await pending.isVisible()).toBe(true);
    await swingStart.fill('17:10');
    release();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Saved');
    expect(await pending.count()).toBe(0);
    expect(await saveDay.isEnabled()).toBe(true);
    expect(await saveSwing.isEnabled()).toBe(true);
    expect(await dayStart.inputValue()).toBe('06:55');
    expect(await swingStart.inputValue()).toBe('17:10');
    const saves = () => requests.filter(v => v.name === 'production-demo-breaks-save').map(v => v.input);
    expect(saves()).toEqual([{ shift: 'day', revision: 1, slots: [{ startMinute: 115, endMinute: 135 }, ...defaults.slice(1)] }]);
    await saveSwing.click();
    await expect.poll(() => swing.getByRole('status').textContent()).toContain('Saved');
    expect(saves().at(-1)).toEqual({ shift: 'swing', revision: 1, slots: [{ startMinute: 130, endMinute: 135 }, ...defaults.slice(1)] });
  } finally { release(); await browser.close(); }
}, 15000);

browserIt('requires reconciliation after a page lifecycle change interrupts a pending save', async () => {
  const browser = await chromium.launch({ executablePath });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page } = await fixture(await browser.newContext(), 'owner');
    const { inFlight } = await deferDaySave(page, held);
    await page.getByRole('button', { name: 'Administration' }).click();
    await page.getByText('Fictional demo break schedules', { exact: true }).click();
    const day = page.locator('[data-break-shift=day]'), swing = page.locator('[data-break-shift=swing]');
    await day.getByLabel('Break 1 start').fill('06:55');
    await swing.getByLabel('Break 1 start').fill('17:05');
    const saveDay = day.getByRole('button', { name: 'Save Day schedule' });
    await saveDay.click();
    await inFlight;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    release();
    await expect.poll(() => day.getByRole('status').textContent()).toContain('Could not verify the save');
    expect(await saveDay.isDisabled()).toBe(true);
    expect(await day.getByRole('button', { name: 'Reload Day schedule' }).isEnabled()).toBe(true);
    expect(await swing.getByRole('button', { name: 'Save Swing schedule' }).isEnabled()).toBe(true);
    expect(await day.getByLabel('Break 1 start').inputValue()).toBe('06:55');
    expect(await swing.getByLabel('Break 1 start').inputValue()).toBe('17:05');
  } finally { release(); await browser.close(); }
}, 15000);
