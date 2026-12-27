/** Total collected beside Revenue on the live Today page and in Transactions. Invented numbers, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { full, ok } from './live-desk-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

const month = (key: string, revenueCents: number, tax: number, fee: number, refunded: number) => ({
  key, label: key.slice(5), revenueCents, activeStudents: 2, attritionPct: 0, newEnrollments: 0, cancels: 0, trials: 0, leads: 0, conversionPct: 0,
  collected: { taxCents: tax, feeCents: fee, totalCents: revenueCents + tax + fee, refundedCents: refunded },
});
const MONTHS = [month('2026-10', 6000000, 21000, 150000, 0), month('2026-11', 7000000, 34055, 176020, 45000), month('2026-12', 7500000, 41200, 190300, 12500)];
type Today = Record<string, any>;
const today = (change: (body: Today) => void = () => {}): Today => {
  const body = structuredClone({ ...(full('/v1/desk/today').body as object), revenueCents: 7500000, collected: MONTHS[2].collected, months: MONTHS });
  change(body);
  return body;
};
async function open(body: Today) {
  const page = bootDesk('#today', path => (path === '/v1/desk/today' ? ok(body) : full(path)));
  await page.settle();
  const click = async (act: string, attrs: Record<string, string>) => { page.click(act, attrs); await page.settle(); };
  return { click, html: page.html, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('Today shows Total collected under Revenue, and the parts of the month that was tapped', async () => {
  const page = await open(today());
  assert.match(page.text(), /Total revenue \$75,000 [\d.]+% Total collected \$77,315/);
  assert.match(page.text(), /Revenue this month \$75,000 Total collected \$77,315/);
  assert.doesNotMatch(page.text(), /Sales tax/);
  await page.click('vital-card', { 'data-id': 'revenue' });
  assert.match(page.text(), /Dec 2026 Revenue \$75,000\.00 Sales tax \$412\.00 Card fees \$1,903\.00 Total collected \$77,315\.00 Refunds already taken off \$125\.00 /);
  await page.click('vital-point', { 'data-id': 'revenue', 'data-month': '2026-11' });
  assert.match(page.text(), /Nov 2026 Revenue \$70,000\.00 Sales tax \$340\.55 Card fees \$1,760\.20 Total collected \$72,100\.75 Refunds already taken off \$450\.00 /);
  // Another card has nothing about money in it.
  await page.click('vital-card', { 'data-id': 'students' });
  assert.doesNotMatch(page.text(), /Sales tax/);
  assert.match(page.text(), /Dec 2026 · 2 students/);
  assert.doesNotMatch(page.html(), /undefined|NaN/);
});

test('with an API that does not send the parts yet, only Revenue shows', async () => {
  const old = (body: Today) => { delete body.collected; body.months.forEach((row: Today) => { delete row.collected; }); };
  const partly = (body: Today) => { delete body.collected.feeCents; body.months.forEach((row: Today) => { row.collected.totalCents = null; }); };
  for (const change of [old, partly]) {
    const page = await open(today(change));
    await page.click('vital-card', { 'data-id': 'revenue' });
    assert.match(page.text(), /Total revenue \$75,000/);
    assert.match(page.text(), /Dec 2026 · \$75,000/);
    assert.match(page.text(), /Revenue this month \$75,000/);
    assert.doesNotMatch(page.html(), /Total collected|Sales tax|Card fees|Refunds already|undefined|NaN/);
  }
});

test('a login without Revenue sees neither number', async () => {
  const page = await open(today(body => { body.revenueCents = null; body.collected = null; body.months.forEach((row: Today) => { row.revenueCents = 0; row.collected = null; }); }));
  assert.match(page.text(), /Active students/);
  assert.doesNotMatch(page.text(), /Total revenue|Revenue this month|Total collected/);
});

test('another school never shows the last school\'s Total collected, while it loads, if it fails, or if the old answer is late', async () => {
  const VERONA = month('2026-12', 1000000, 5000, 20000, 0);
  const verona = ok(today(body => { body.revenueCents = VERONA.revenueCents; body.collected = VERONA.collected; body.months = [VERONA]; }));
  const waiting: Record<string, (reply: any) => void> = {};
  let held = false;
  const page = bootDesk('#today', (path, _body, _method, query) => {
    if (path !== '/v1/desk/today') return full(path);
    return held ? new Promise(resolve => { waiting[query?.get('locationId') || 'all'] = resolve; }) : ok(today());
  });
  const text = () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const pick = async (id: string) => { page.click('school', { 'data-id': id }); await page.settle(); };
  await page.settle();
  assert.match(text(), /Revenue this month \$75,000 Total collected \$77,315/);
  held = true;
  await pick('verona');
  assert.match(text(), /Revenue this month — Active members/);
  assert.doesNotMatch(text(), /Total collected|\$77,315/);
  waiting.verona({ status: 500, body: null });
  await page.settle();
  assert.match(text(), /could not be loaded/);
  assert.match(text(), /Revenue this month — Active members/);
  assert.doesNotMatch(text(), /Total collected|\$77,315/);
  // All schools is asked for and Verona is picked before that answers.
  await pick('all');
  await pick('verona');
  waiting.verona(verona);
  await page.settle();
  waiting.all(ok(today()));
  await page.settle();
  assert.match(text(), /Revenue this month \$10,000 Total collected \$10,250/);
  assert.doesNotMatch(text(), /\$77,315/);
});

test('a login with one school gets its Today page when the numbers arrive after the login does', async () => {
  let answer: (reply: any) => void = () => {};
  const page = bootDesk('#today', path => {
    if (path === '/v1/desk/today') return new Promise(resolve => { answer = resolve; });
    if (path === '/v1/staff/me') return ok({ ...(full(path).body as object), locationIds: ['verona'], allSchools: false });
    return full(path);
  });
  await page.settle();
  answer(ok(today()));
  await page.settle();
  assert.match(page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), /Revenue this month \$75,000 Total collected \$77,315/);
});
