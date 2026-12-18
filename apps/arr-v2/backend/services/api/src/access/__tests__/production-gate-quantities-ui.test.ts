import {existsSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {readFile} from 'node:fs/promises';
import {chromium} from '@playwright/test';
import {describe, expect, it} from 'vitest';
import {shiftRoutes, type ProductionShift} from '../workspace/production-shifts.js';
import type {User} from '../workspace/model.js';
import type {WorkspaceTx} from '../workspace/store.js';

const sourcePath = new URL('../public/production.js', import.meta.url);
const stylePath = new URL('../public/production.css', import.meta.url);
const browserCandidates = [process.env.CHROME_PATH, chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].filter((value): value is string => Boolean(value));
const browserExecutable = browserCandidates.find(existsSync);
const browserIt = browserExecutable ? it : it.skip;

describe('gate quantity controls', () => {
  it('uses a caret-only accessible disclosure with editable Gate Passes and Gate Holds', async () => {
    const [source, styles] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(stylePath, 'utf8')]);
    expect(source).toContain('<summary><small>${timing}<span class="sr-only"> · Gate quantities</span><span class="segment-quantity-caret" aria-hidden="true">▸</span></small></summary>');
    expect(source).not.toContain('<summary>Reported quantities</summary>');
    expect(source).toContain('data-gate-passes');
    expect(source).toContain('data-gate-holds');
    expect(source).toContain('Save gate quantities');
    expect(styles).toContain('.segment-quantity-caret{display:inline-block;');
    expect(styles).toContain('.reported-quantities[open] .segment-quantity-caret{transform:rotate(90deg)}');
    expect(styles).toContain('.assignment-summary::before{content:\'▸\';flex:0 0 auto;font-size:1.45rem;');
  });

  it('places each production-segment caret on its timing line instead of a third row', async () => {
    const [source, styles] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(stylePath, 'utf8')]);
    expect(source).toContain("reportedQuantities(v,editable&&s.status!=='closed',segmentTiming(v,s.simulatedBreaks))");
    expect(source).toContain("v.kind==='production'?reportedQuantities");
    expect(styles).toContain('.reported-quantities{margin-top:0;');
    expect(styles).toContain('.reported-quantities summary{cursor:pointer;display:flex;align-items:center;');
    expect(styles).toContain('.gate-quantity-content{margin-top:.4rem;}');
  });

  it('uses the same Gate Passes and Gate Holds labels in Feedback and synchronizes the active station', async () => {
    const source = await readFile(sourcePath, 'utf8');
    expect(source).toContain("uiInput('reportedMoves','Gate Passes'");
    expect(source).toContain("uiInput('rejected','Gate Holds'");
    expect(source).toContain('function bindGateQuantitySync');
    expect(source).toContain('saveGateQuantities');
  });

  it('saves from either location without rerendering open carets and keeps the two fields side by side', async () => {
    const [source, styles] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(stylePath, 'utf8')]);
    expect(source).toContain('id="save-feedback-gate-quantities"');
    expect(source).toContain('async function saveGateQuantities');
    expect(source).toContain("action:'segment-counts'");
    expect(source).not.toContain("await action('segment-counts'");
    expect(styles).toContain('.gate-quantity-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr));');
  });

  it('labels zero simulated Gate Passes without relabeling a manually entered zero', async () => {
    const source = await readFile(sourcePath, 'utf8');
    const render = runInNewContext(source.slice(source.indexOf('function reportedQuantities('),
      source.indexOf('function bindGateQuantitySync(')) + '; reportedQuantities', { esc: String });
    const manual = { id: 'manual', reportedMoves: 0 };
    expect(render({ ...manual, countSource: 'simulated' })).toContain('Simulated Gate Passes');
    expect(render(manual)).not.toContain('Simulated Gate Passes');
  });

  browserIt('saves only changed gate fields from Timeline and Feedback without relabeling simulated Passes', async () => {
    const [html, source, stationQr] = await Promise.all(['production.html', 'production.js', 'station-qr.js'].map(name => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8')));
    const body = html.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? '';
    const user = {id:'manager', username:'manager', role:'manager', forms:['arr'], active:true} as User;
    const operator = {id:'person-1', username:'person-1', active:true};
    const now = new Date().toISOString();
    let shift: ProductionShift = {id:'gate-shift', operator:operator.id, username:operator.username, workDate:'2026-10-01', shift:'day', team:'Team A', status:'in_progress', revision:1,
      segments:[{id:'gate-segment', kind:'production', stage:'Packaging', product:'Sleeves', station:'P1', start:now, end:null, reportedMoves:50, countSource:'simulated', extras:{countType:'estimated', unit:'units', rejected:1}}],
      data:{}, formSnapshot:{definition:{fields:[]}}, createdAt:now, updatedAt:now, shares:{}, readiness:null, history:[]};
    const tx = {
      get: async (kind:string) => kind === 'production-settings' ? {crewAssignments:{[operator.id]:{managerIds:[user.id]}}} : structuredClone(shift),
      put: async (_kind:string, _id:string, next:ProductionShift) => { shift = structuredClone(next); },
    } as unknown as WorkspaceTx;
    const requests: object[] = [];
    const browser = await chromium.launch({headless:true, executablePath:browserExecutable});
    try {
      const page = await browser.newPage({reducedMotion:'reduce'});
      await page.route('https://arr.test/', route => route.fulfill({contentType:'text/html', body}));
      await page.route('https://arr.test/v2/production-*', async route => {
        const name = route.request().url().split('/').at(-1)!;
        const input = JSON.parse(route.request().postData() || '{}');
        const projected = {...shift, canCorrect:true, canManage:true};
        if (name === 'production-catalog') return route.fulfill({json:{user, operators:[operator], products:[], forms:[], config:{teams:['Team A']}, capabilities:{operationalManager:true}}});
        if (name === 'production-shift-presence' || name === 'production-shift-list') return route.fulfill({json:{shifts:[projected], canManage:true}});
        if (name === 'production-shift-detail') return route.fulfill({json:{shift:projected}});
        if (name === 'production-shift-action') {
          requests.push(input);
          return route.fulfill({json:await shiftRoutes(tx, user, undefined, name, input)});
        }
        return route.fulfill({json:{}});
      });
      await page.goto('https://arr.test/');
      await page.addScriptTag({content:stationQr});
      await page.addScriptTag({content:source});
      await page.locator('[data-shift="gate-shift"]').click();
      const detail = page.locator('[data-segment-quantities="gate-segment"]');
      await detail.locator('summary').click();
      const feedback = page.locator('.feedback-section').filter({has:page.locator('#save-feedback-gate-quantities')});
      await feedback.locator('summary').click();
      const save = async (button:string, status:string, expected:object) => {
        page.once('dialog', dialog => dialog.accept('Gate count correction'));
        const responsePromise = page.waitForResponse(response => response.url() === 'https://arr.test/v2/production-shift-action');
        await page.locator(button).click();
        expect((await responsePromise).ok()).toBe(true);
        await expect.poll(() => page.locator(status).textContent()).toBe('Gate quantities saved.');
        expect(requests.at(-1)).toEqual({id:shift.id, action:'segment-counts', segmentId:'gate-segment', reason:'Gate count correction', ...expected});
      };
      await detail.locator('[data-gate-holds]').fill('2');
      await save('[data-save-gate-quantities]', '[data-gate-status]', {revision:1, gateHolds:2});
      expect(await detail.locator('[data-simulated-gates]').isVisible()).toBe(true);
      expect(await feedback.locator('[name=rejected]').inputValue()).toBe('2');
      await feedback.locator('[name=reportedMoves]').fill('0');
      await save('#save-feedback-gate-quantities', '#feedback-gate-status', {revision:2, gatePasses:0});
      expect(await detail.locator('[data-simulated-gates]').count()).toBe(0);
      expect(await detail.locator('[data-gate-passes]').inputValue()).toBe('0');
      expect(shift.segments[0]).toMatchObject({reportedMoves:0, extras:{rejected:2}});
      await feedback.locator('[name=reportedMoves]').fill('');
      await save('#save-feedback-gate-quantities', '#feedback-gate-status', {revision:3, gatePasses:''});
      expect(shift.segments[0]).toMatchObject({reportedMoves:null, extras:{rejected:2, countType:'not_counted'}});
      expect(requests).toHaveLength(3);
    } finally {
      await browser.close();
    }
  }, 15000);

  browserIt('renders an accessible inline caret that toggles Gate controls without overflow or losing open state', async () => {
    const styles = await readFile(stylePath, 'utf8');
    const browser = await chromium.launch({headless: true, executablePath: browserExecutable});
    const page = await browser.newPage({viewport: {width: 390, height: 844}});
    try {
      await page.setContent(`<style>${styles}</style><main><details class="assignment-disclosure"><summary class="assignment-summary"><span>Station selection</span></summary></details><ol class="shift-timeline"><li><strong>Packaging · · Compression sleeves</strong><details class="reported-quantities"><summary><small>10/20/2026 9:02 AM — Now · · <span class="segment-kind">Production · <strong class="segment-duration">1h 16m</strong> elapsed</span><span class="sr-only"> · Gate quantities</span><span class="segment-quantity-caret" aria-hidden="true">▸</span></small></summary><div class="gate-quantity-content"><div class="gate-quantity-grid"><label>Gate Passes<input data-gate-passes type="number"></label><label>Gate Holds<input data-gate-holds type="number"></label></div><button type="button" data-save-gate-quantities>Save gate quantities</button><small data-gate-status role="status"></small></div></details></li></ol></main>`);
      await page.locator('[data-save-gate-quantities]').evaluate((button) => button.addEventListener('click', () => { button.parentElement!.querySelector('[data-gate-status]')!.textContent = 'Gate quantities saved.'; }));
      const summary = page.locator('.reported-quantities summary');
      expect(await summary.getAttribute('aria-label')).toBeNull();
      expect(await page.getByText('▸').getAttribute('aria-hidden')).toBe('true');
      const accessibility = await summary.ariaSnapshot();
      expect(accessibility).toContain('1h 16m');
      expect(accessibility).toContain('elapsed · Gate quantities');
      expect(accessibility).not.toContain('▸');
      await summary.click();
      expect(await page.locator('.reported-quantities').getAttribute('open')).toBe('');
      expect(await page.locator('[data-gate-passes]').isVisible()).toBe(true);
      await page.locator('[data-save-gate-quantities]').click();
      expect(await page.locator('.reported-quantities').getAttribute('open')).toBe('');
      expect(await page.locator('[data-gate-status]').textContent()).toBe('Gate quantities saved.');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      expect(await page.locator('.segment-quantity-caret').evaluate((node) => getComputedStyle(node).fontSize)).toBe(await page.locator('.assignment-summary').evaluate((node) => getComputedStyle(node, '::before').fontSize));
    } finally {
      await browser.close();
    }
  }, 15000);
});
