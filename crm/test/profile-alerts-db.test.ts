/** What staff see first on a student's page. Invented families, a fake card network, a pretend clock. */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { familyFailures, listFailedPayments } from '../src/failed-payments.ts';
import { birthdayText, profileTop, studentAlerts } from '../src/profile-alerts.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_profile_alerts'); });
beforeEach(async () => { await w.reset(); });
after(async () => { await w.pool.end(); });

const actor = (over: Record<string, unknown> = {}) => ({
  role: 'staff', platformRole: 'front_desk', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, ...over,
}) as any;
const top = async (kid: Kid, over: { money?: boolean; who?: any; person?: Record<string, unknown>; pool?: any } = {}) => {
  const person = { ...await w.one('select id::text, family_id::text, location_id, status::text, birth_date::text, medical_notes, restrictions, hold_resume_on::text from members where id = $1', [kid.member]), ...over.person };
  return profileTop(over.pool || w.pool as any, over.who || actor(), ENV as any, { person, lastClassOn: '', money: over.money !== false, now: new Date(w.today() + 'T18:00:00Z') });
};
const kinds = (got: { alerts: Array<{ kind: string }> }) => got.alerts.map(row => row.kind);

test('a declined payment is said on the student and on a brother’s page, in the words of the Failed payments page', async () => {
  const kid = await w.kid({ name: 'Ana' });
  const brother = await w.kid({ name: 'Abe', family: kid.family, dueOn: '2027-01-20', card: false });
  const stranger = await w.kid({ name: 'Other', dueOn: '2027-01-20' });
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  const page = await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], new Date('2027-01-01T18:00:00Z'));
  const got = await top(kid);
  assert.deepEqual(kinds(got), ['declined']);
  assert.equal(got.alerts[0].title, 'Payment declined Jan 1');
  assert.match(got.alerts[0].text, /^\$100\.00\. .*Next try Jan 4\.$/);
  assert.ok(got.alerts[0].text.includes(page.payments[0].reason), 'the same reason as the page');
  assert.match((await top(brother)).alerts[0].text, /^\$100\.00 for Ana Sample\./);
  assert.deepEqual(kinds(await top(stranger)), []);
});

test('a family’s own list is that family’s part of the page, for every kind of failed payment', async () => {
  const kids = [await w.kid({ name: 'Declined' }), await w.kid({ name: 'Unclear' }), await w.kid({ name: 'Bare', card: false }), await w.kid({ name: 'Cash', cash: true }), await w.kid({ name: 'Old', dueOn: '2027-02-01' }), await w.kid({ name: 'Expired', card: false, dueOn: '2027-01-15' })];
  w.answers.set(kids[0].profile, ['decline']);
  w.answers.set(kids[1].profile, ['drop']);
  await w.card(kids[5].family, 'waunakee', '81999001', { expYear: 2026 });
  await w.pool.query(`insert into billing_dunning (membership_id, member_id, location_id, invoice_number, attempt, first_failed_on, last_attempt_on, next_retry_on, status, membership_status, amount_cents)
     values ($1, $2, 'waunakee', 'old-1', 1, '2026-12-20', '2026-12-20', '2026-12-23', 'open', 'active', 9900)`, [kids[4].membership, kids[4].member]);
  await w.run();
  const now = new Date('2027-01-01T18:00:00Z');
  const page = await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], now);
  let declined = 0; let expired = 0;
  for (const kid of kids) {
    const mine = await familyFailures(w.pool as any, ENV as any, { familyId: kid.family, locationIds: ['waunakee'], now, nextOn: null });
    declined += mine.declined.length ? 1 : 0;
    expired += mine.cardExpired ? 1 : 0;
    for (const row of mine.declined) assert.deepEqual(row, page.payments.find(item => item.id === row.id), kid.name);
  }
  assert.deepEqual([declined, expired], [page.declinedFamilies, page.expiredFamilies]);
  assert.deepEqual([declined, expired], [2, 1]);
});

test('without payment rights nothing about money is sent, and other alerts still are', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  const got = await top(kid, { money: false, person: { medical_notes: 'Peanut allergy' } });
  assert.deepEqual([kinds(got), got.nextPayment], [['medical'], null]);
  assert.doesNotMatch(JSON.stringify(got), /declined|\$|card/i);
});

test('the next payment is what the morning run will take, with its card', async () => {
  const kid = await w.kid({ dueOn: '2027-01-05', cents: 15900 });
  assert.deepEqual((await top(kid)).nextPayment, { on: '2027-01-05', amountCents: 15900, feeCents: 0, bank: false, how: 'saved', methodLabel: 'Visa ending ' + kid.profile.slice(-4) });
  await w.pool.query(`update payment_profiles set method_type = 'bank' where family_id = $1`, [kid.family]);
  assert.equal((await top(kid)).nextPayment?.bank, true, 'a bank account, so its fee is not called a card fee');
  await w.pool.query(`update payment_profiles set method_type = 'card' where family_id = $1`, [kid.family]);
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_amount_cents) values ($1, '2027-01-05', 15900, 5000)`, [kid.membership]);
  assert.equal((await top(kid)).nextPayment?.amountCents, 5000, 'a one-time price is what is charged');
  const bare = await w.kid({ dueOn: '2027-01-05', card: false });
  assert.deepEqual([(await top(bare)).nextPayment?.how, (await top(bare)).nextPayment?.methodLabel], ['none', '']);
  const cash = await w.kid({ dueOn: '2027-01-05', cash: true });
  assert.equal((await top(cash)).nextPayment?.how, 'desk');
  await w.pool.query(`update merchant_accounts set billing_start_on = null where location_id = 'waunakee'`);
  assert.equal((await top(kid)).nextPayment?.how, 'desk', 'a school the CRM does not bill yet names no card');
});

test('an expired card, and one that ends before the next payment', async () => {
  const old = await w.kid({ dueOn: '2027-01-20', card: false });
  await w.card(old.family, 'waunakee', '81999001', { expYear: 2026 });
  assert.deepEqual(kinds(await top(old)), ['card_expired']);
  const soon = await w.kid({ dueOn: '2027-02-05', card: false });
  await w.card(soon.family, 'waunakee', '81999002', { expYear: 2099 });
  assert.deepEqual(kinds(await top(soon)), []);
  await w.pool.query(`update payment_profiles set exp_year = 2027, exp_month = 1 where family_id = $1`, [soon.family]);
  const got = await top(soon);
  assert.deepEqual(kinds(got), ['card_expires']);
  assert.match(got.alerts[0].text, /Feb 5 payment/);
});

test('a login for another school gets no payment of this one', async () => {
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  assert.deepEqual(kinds(await top(kid, { who: actor({ locationIds: ['verona'] }) })).filter(kind => kind === 'declined'), []);
});

test('payments that cannot be read say so, and the rest still opens', async () => {
  const kid = await w.kid();
  const broken = { query: async (sql: string, args: unknown[]) => { if (/recurring_billing_items|imported_billing_schedules/.test(sql)) throw new Error('down'); return w.pool.query(sql, args as any); } };
  assert.deepEqual(kinds(await top(kid, { pool: broken, person: { medical_notes: 'Asthma' } })), ['money_unchecked', 'medical']);
});

test('a planned last day', async () => {
  const kid = await w.kid({ dueOn: '2027-03-01' });
  await w.pool.query(`insert into scheduled_cancellations (membership_id, location_id, received_on, earliest_completion_on, effective_on, reason) values ($1, 'waunakee', '2027-01-01', '2027-01-31', '2027-01-31', 'Moving')`, [kid.membership]);
  assert.deepEqual((await top(kid)).alerts.map(row => [row.kind, row.title]), [['last_day', 'Last day Jan 31']]);
});

test('hold, medical, birthday, and not seen, only when true', () => {
  const said = (person: Record<string, unknown>, lastClassOn = '') => studentAlerts({ person: { status: 'active', location_id: 'waunakee', ...person }, lastClassOn, lastDay: '', today: '2026-12-29' }).map(row => [row.kind, row.title, row.text]);
  assert.deepEqual(said({}), []);
  assert.deepEqual(said({ medical_notes: 'None', restrictions: 'n/a' }), []);
  assert.deepEqual(said({ status: 'hold', hold_resume_on: '2027-01-20' }, '2026-10-01'), [['hold', 'On hold', 'Back Jan 20.']]);
  assert.deepEqual(said({}, '2026-12-16'), []);
  assert.deepEqual(said({}, '2026-12-15'), [['not_seen', 'Not seen for 14 days', 'Last class Dec 15.']]);
  assert.deepEqual(said({ location_id: 'goninjaW' }, '2026-10-01'), [], 'Go Ninja goes by session');
  assert.equal(birthdayText('2018-12-29', '2026-12-29'), 'Turns 8 today.');
  assert.equal(birthdayText('2018-01-02', '2026-12-29'), 'Turns 9 on Saturday, Jan 2.');
  assert.equal(birthdayText('2018-01-05', '2026-12-29'), '');
});
