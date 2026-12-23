import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

await import(new URL('../preview/gymdesk-counts-2026-11-30.js', import.meta.url).href);
await import(new URL('../ui/studio-ops.js', import.meta.url).href);

const counts = (globalThis as unknown as {
  CRM_GYMDESK_COUNTS: {
    asOf: string;
    schools: Record<string, { active: Record<string, number> }>;
  };
}).CRM_GYMDESK_COUNTS;

const studio = (globalThis as unknown as {
  CrmStudio: {
    vitalSeries: (scope?: string, locationIds?: string[]) => {
      sample: boolean;
      live: boolean;
      label: string;
      anchorMonth: string;
      anchorSource: string;
      activeAnchored: boolean;
      beltTestFeeCents: number;
      feeModel: string;
      scope: string;
      locationIds: string[];
      months: Array<{
        key: string;
        label: string;
        activeStudents: number;
        revenueCents: number;
        newEnrollments: number;
        cancels: number;
        trials: number;
        attritionPct: number;
        conversionPct: number;
      }>;
    };
    pulseHtml: (ctx: {
      esc: (value: unknown) => string;
      store: { schoolScope: string; studio?: Record<string, unknown> };
      ui: { vitalRange?: number; vitalOpen?: string; vitalPoint?: string; allowedSchools?: string[] | null };
      asOf: string;
    }) => string;
  };
}).CrmStudio;

const IDS = ['waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV'] as const;

function activeOf(id: string) {
  return Object.values(counts.schools[id].active).reduce((sum, n) => sum + n, 0);
}

function esc(value: unknown) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pulse(scope: string, ui: { vitalRange?: number; vitalOpen?: string; vitalPoint?: string } = {}) {
  (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
  return studio.pulseHtml({
    esc,
    store: { schoolScope: scope },
    ui,
    asOf: '2026-12-01',
  });
}

test('november active students are the count snapshot, and history is seeded', () => {
  assert.equal(activeOf('waunakee'), 367);
  assert.equal(activeOf('verona'), 148);
  assert.equal(activeOf('eastmad'), 77);
  assert.equal(activeOf('deforest'), 99);
  assert.equal(activeOf('goninjaW'), 152);
  assert.equal(activeOf('goninjaV'), 77);

  const all = studio.vitalSeries('all');
  const again = studio.vitalSeries('all');
  assert.deepEqual(all, again);
  assert.equal(all.live, false);
  assert.equal(all.sample, true);
  assert.equal(all.label, 'Sample trend data');
  assert.equal(all.anchorMonth, '2026-11');
  assert.equal(all.anchorSource, 'gymdesk-counts-2026-11-30');
  assert.equal(all.activeAnchored, true);
  assert.equal(all.beltTestFeeCents, 0);
  assert.equal(all.feeModel, 'included_2027');
  assert.equal(all.months.length, 12);
  assert.equal(all.months[0].key, '2025-12');
  assert.equal(all.months[11].key, '2026-11');
  assert.equal(all.months[11].activeStudents, 920);
  assert.deepEqual(all.locationIds, [...IDS]);

  let active = 0;
  let revenue = 0;
  let enrolled = 0;
  let cancels = 0;
  let trials = 0;
  for (const id of IDS) {
    const series = studio.vitalSeries(id);
    assert.equal(series.scope, id);
    assert.deepEqual(series.locationIds, [id]);
    assert.equal(series.months[11].activeStudents, activeOf(id));
    assert.equal(JSON.stringify(series).includes('tel:'), false);
    assert.equal(JSON.stringify(series).includes('sms:'), false);
    const last = series.months[11];
    active += last.activeStudents;
    revenue += last.revenueCents;
    enrolled += last.newEnrollments;
    cancels += last.cancels;
    trials += last.trials;
    for (let i = 1; i < series.months.length; i++) {
      const month = series.months[i];
      const prior = series.months[i - 1];
      assert.equal(month.newEnrollments - month.cancels, month.activeStudents - prior.activeStudents);
      assert.ok(month.revenueCents > 0);
      assert.ok(month.activeStudents > 0);
      assert.ok(month.trials >= month.newEnrollments);
      const base = month.activeStudents + month.cancels;
      assert.equal(month.attritionPct, Math.round((month.cancels / base) * 1000) / 10);
    }
  }
  const nov = all.months[11];
  assert.equal(nov.activeStudents, active);
  assert.equal(nov.revenueCents, revenue);
  assert.equal(nov.newEnrollments, enrolled);
  assert.equal(nov.cancels, cancels);
  assert.equal(nov.trials, trials);
  assert.equal(nov.attritionPct, Math.round((nov.cancels / (nov.activeStudents + nov.cancels)) * 1000) / 10);
  assert.equal(nov.conversionPct, Math.round((nov.newEnrollments / nov.trials) * 1000) / 10);

  const pair = studio.vitalSeries('all', ['waunakee', 'goninjaW']);
  assert.equal(pair.months[11].activeStudents, 367 + 152);
  assert.deepEqual(pair.locationIds, ['waunakee', 'goninjaW']);
});

test('vital stats renders a 6 month default, a 12 month range, and sample labels', () => {
  const html = pulse('all');
  assert.match(html, /aria-label="Vital Stats"/);
  assert.match(html, /Sample trend data/);
  assert.match(html, /Revenue history is sample/);
  assert.match(html, /Belt testing is included with tuition/);
  assert.match(html, /data-months="6" aria-pressed="true"/);
  assert.match(html, /data-months="12" aria-pressed="false"/);
  assert.match(html, /data-range="6"/);
  assert.match(html, /data-metric="revenue"/);
  assert.match(html, /data-metric="students"/);
  assert.match(html, /data-metric="attrition"/);
  assert.match(html, /data-metric="flow"/);
  assert.match(html, /data-metric="conversion"/);
  assert.match(html, /<svg /);
  assert.match(html, /Attendance today/);
  assert.match(html, />920</);
  assert.equal((html.match(/>494</g) || []).length, 0);
  assert.match(html, /Collected/);
  assert.match(html, /vital-today/);
  assert.equal(html.includes('chart.js'), false);
  assert.equal(html.includes('cdn.'), false);
  assert.equal(html.toLowerCase().includes('tel:'), false);
  assert.equal(html.toLowerCase().includes('sms:'), false);
  assert.equal(/test fee/i.test(html), false);
  assert.equal(html.includes('$100'), false);

  const year = pulse('all', { vitalRange: 12, vitalOpen: 'students' });
  assert.match(year, /data-months="12" aria-pressed="true"/);
  assert.match(year, /data-range="12"/);
  assert.match(year, /aria-expanded="true"/);
  assert.match(year, />Dec</);
  assert.match(year, />Nov</);
  assert.match(year, /data-act="vital-point"/);

  const ninja = pulse('goninjaW', { vitalRange: 6, vitalOpen: 'revenue' });
  assert.match(ninja, /at Go Ninja Waunakee/);
  assert.match(html, /across all schools/);
  assert.match(ninja, /152/);
  assert.equal(ninja.includes('>920<'), false);
});

test('live desk vital stats use CRM totals and drop sandbox copy', () => {
  (globalThis as unknown as { window: typeof globalThis; CRM_LIVE_DESK: boolean }).window = globalThis;
  (globalThis as unknown as { CRM_LIVE_DESK: boolean }).CRM_LIVE_DESK = true;
  const html = studio.pulseHtml({
    esc,
    store: { schoolScope: 'all' },
    ui: {
      crmToday: {
        source: 'crm',
        revenueCents: 0,
        headcount: 12,
        trialsThisWeek: 1,
        attendanceToday: 2,
        months: [{ key: '2026-12', label: '12', activeStudents: 12, revenueCents: 0, newEnrollments: 0, cancels: 0, trials: 1, attritionPct: 0, conversionPct: 0 }],
        schools: [{ locationId: 'waunakee', members: 12 }],
      },
    },
    asOf: '2026-12-23',
    liveDesk: true,
  } as {
    esc: (value: unknown) => string;
    store: { schoolScope: string };
    ui: Record<string, unknown>;
    asOf: string;
    liveDesk: boolean;
  });
  assert.match(html, /from the live CRM/);
  assert.match(html, /Live trend data/);
  assert.match(html, />12</);
  assert.equal(html.includes('Sandbox totals'), false);
  assert.equal(html.includes('Sample trend data'), false);
  assert.equal(html.includes('Nothing was sent or charged'), false);
  assert.equal(html.includes('Belt testing is included with tuition'), false);
  assert.equal(html.includes('November 2026 active students'), false);
  delete (globalThis as unknown as { CRM_LIVE_DESK?: boolean }).CRM_LIVE_DESK;
});

test('the desk pulse route does not serve the monthly series', () => {
  const ui = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');
  const series = ui.slice(ui.indexOf('function vitalSeries'), ui.indexOf('function trendSvg'));
  assert.equal(series.includes('Math.random'), false);
  assert.equal(series.includes('fetch('), false);
  assert.equal(series.includes('/v1/'), false);

  const api = readFileSync(join(root, '../src/studio-ops.ts'), 'utf8');
  const start = api.indexOf("if (method === 'GET' && (head === 'pulse'");
  const end = api.indexOf("if (method === 'GET' && head === 'retention'");
  const block = api.slice(start, end);
  assert.equal(block.includes('trends'), false);
  assert.equal(block.includes('vitalSeries'), false);
  assert.match(api, /no feature flag is switched on/);

  const preview = readFileSync(join(root, '../../docs/crm/PORTAL-PREVIEW.md'), 'utf8');
  assert.match(preview, /Sample trend data/);
  assert.match(preview, /"activeStudents": 920/);
  assert.match(preview, /does not return `trends`/);
  assert.match(preview, /No feature flag is turned on/);
});
