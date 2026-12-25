/**
 * Walks every page of the live staff desk at a desktop and a phone width, with the server
 * busy, empty, refusing (403), broken (500), and offline. Real screen scripts, stubbed API.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { ANA, CLASS, EVENT, PARENT, empty, full } from './live-desk-fixtures.ts';

const PAGES = ['#today', '#radar', '#members', '#leads', '#trials', '#pipeline', '#audience', '#ads', '#map', '#funnel', '#testing', '#settings', '#schedule', '#events',
  '#private-lessons', '#messages', '#pos', '#door', '#failed-payments', '#card-rescue', '#billing', '#billing-run', '#transactions', '#waivers'];
const WIDTHS = [1280, 375];
const refuse = (status: number, code: string) => (): Reply => ({ status, body: { error: { code, message: 'Not available.' } } });
const MODES: Record<string, (path: string) => Reply> = {
  normal: full, empty, '403': refuse(403, 'forbidden'), '500': refuse(500, 'server_error'), offline: () => { throw new Error('offline'); },
};
/** Words that belong to a test studio, a developer, or a made-up family. */
const WRONG = /sandbox|preview|practice (list|screen|schedule)|_ENABLED|\bsample\b|gated|\bAPI\b|Firebase|cutover|CRM path|id token|Worker|\b(Riley|Casey|Avery|Quinn|Skyler|Indigo|Harper|Blake)\b|undefined|\bNaN\b|\[object|Invalid Date|T\d\d:\d\d:\d\d/i;

/** What a person can read: the text, plus labels, hints, and typed values. */
export function words(html: string): string {
  const hints = [...html.matchAll(/ (?:placeholder|aria-label|title|alt|value)="([^"]*)"/g)].map(row => row[1]).filter(text => /\s|[A-Z]/.test(text));
  return html.replace(/<(svg|script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, '\n') + '\n' + hints.join('\n');
}
function wrongLines(html: string): string[] {
  return [...new Set(words(html).split('\n').map(line => line.trim()).filter(line => WRONG.test(line)))];
}

const stuck = ['403', '500', 'offline'];
for (const [mode, answer] of Object.entries(MODES)) {
  for (const width of WIDTHS) {
    test(`every live page draws with real words at ${width}px (${mode})`, async () => {
      const wrong: string[] = [];
      for (const hash of PAGES) {
        const desk = bootDesk(hash, answer, width);
        await desk.settle();
        const html = desk.html();
        assert.match(html, /<h1>[^<]+<\/h1>/, hash + ' drew no page');
        assert.equal(html.includes('<img src=x'), false, hash + ' did not escape a name');
        for (const line of wrongLines(html)) wrong.push(`${hash}: ${line}`);
        if (stuck.includes(mode) && /Loading|Connecting/.test(words(html))) wrong.push(`${hash} still says it is loading`);
        assert.ok(desk.total() < 60, `${hash} made ${desk.total()} calls`);
      }
      assert.deepEqual(wrong, []);
    });
  }
}

test('sheets and side panels use real words too', async () => {
  const steps: [string, [string, Record<string, string>?][]][] = [
    ['#members', [['open', { 'data-id': ANA }]]],
    ['#members', [['open', { 'data-id': ANA }], ['me-member'], ['inc-log-open'], ['pm-add', { 'data-id': ANA }]]],
    ['#members', [['open', { 'data-id': ANA }], ['me-parent', { 'data-id': PARENT }]]],
    ['#members', [['more']]],
    ['#members', [['cmd-open']]],
    ['#members', [['compose-member', { 'data-id': ANA, 'data-channel': 'text' }]]],
    ['#today', [['mp-walkin-open']]],
    ['#today', [['class-open', { 'data-id': CLASS }]]],
    ['#leads', [['pipe-transition', { 'data-tx': 'book-trial', 'data-id': 'l1' }]]],
    ['#leads', [['lead-pick', { 'data-id': 'l1' }]]],
    ['#testing', [['bt-open', { 'data-id': EVENT }]]],
    ['#radar', [['rr-send', { 'data-id': ANA }]]],
  ];
  const wrong: string[] = [];
  for (const width of WIDTHS) for (const [hash, clicks] of steps) {
    const desk = bootDesk(hash, full, width);
    await desk.settle();
    const before = desk.html();
    for (const [act, attrs] of clicks) { desk.click(act, attrs); await desk.settle(); }
    assert.notEqual(desk.html(), before, clicks.map(row => row[0]).join(' ') + ' did nothing');
    for (const line of wrongLines(desk.html())) wrong.push(`${hash} ${clicks.map(row => row[0]).join(' ')}: ${line}`);
  }
  assert.deepEqual(wrong, []);
});

test('pages that run on made-up people are not in the menu, Find, or behind an old link', async () => {
  const menu = ['#today', '#members', '#messages'];
  for (const hash of menu) {
    const desk = bootDesk(hash, full);
    await desk.settle();
    desk.click('cmd-open');
    for (const gone of ['data-tab="shift"', 'data-tab="feedback"', 'data-view="camp"', 'data-view="legacy"', 'data-view="cancels"', 'data-view="social"', 'data-view="reviews"', 'data-view="metrics"', 'data-hash="#shift"']) {
      assert.equal(desk.html().includes(gone), false, `${hash} still offers ${gone}`);
    }
  }
  for (const hash of ['#shift', '#metrics', '#camp', '#academy', '#legacy', '#cancels', '#photos', '#referrals', '#reviews', '#social', '#member-profile', '#member-household', '#member-add', '#member-history', '#member-view', '#member-refund', '#money', '#household', '#proshop', '#dunning', '#rescue', '#quizzes', '#feedback']) {
    const desk = bootDesk(hash, full);
    await desk.settle();
    assert.deepEqual(wrongLines(desk.html()), [], hash);
  }
});

test('Billing shows no totals until the server answers, and says so when it does not', async () => {
  const mode = (reply: Reply | null) => (path: string) => (path.startsWith('/v1/financials/summary') && reply ? reply : full(path));
  const refused = bootDesk('#billing', mode({ status: 500, body: {} }), 1280);
  await refused.settle();
  assert.match(refused.html(), /These totals did not load\.[\s\S]*retry-billing/);
  assert.doesNotMatch(refused.html(), />Past due</);
  const tile = { cents: 12300 };
  const shown = bootDesk('#billing', mode({ status: 200, body: { asOf: '2027-01-05', tiles: { collected: tile, stillExpected: tile, pastDue: tile }, months: [], categories: [] } }), 1280);
  await shown.settle();
  assert.match(shown.html(), />Past due<[\s\S]*\$123\.00/);
});
