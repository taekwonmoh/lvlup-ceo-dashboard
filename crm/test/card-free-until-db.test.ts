/**
 * A membership's free period: through memberships.card_not_required_until a student on that
 * membership books at that school with no card saved, and the day after the card rule is back.
 * Invented families, a fake card network. Nothing here is a real person, id, or date.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Actor } from '../src/auth.ts';
import { enforceRegistration, getRegistrationEligibility } from '../src/registration-eligibility.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const root = dirname(fileURLToPath(import.meta.url));
const COLUMN = 'card_not_required_until';
const MIGRATION = readFileSync(join(root, '../migrations/308_card_not_required_until.sql'), 'utf8');
const UNDO = readFileSync(join(root, '../migrations/undo/308_card_not_required_until.sql'), 'utf8');
const LAST = '2027-01-20';
const SESSION = '00000000-0000-4000-8000-00000000c0de';

let w: World;
before(async () => { w = await makeWorld('crm_card_free_until_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); });

const freeUntil = (kid: Kid, day: string | null) => w.pool.query(`update memberships set ${COLUMN} = $2::date where id = $1`, [kid.membership, day]);
const gate = (kid: Kid, asOf: string, school = 'waunakee') => getRegistrationEligibility(w.pool as any, kid.member, { locationId: school, asOf });
const parent = (kid: Kid): Actor => ({ role: 'guardian', email: 'parent@example.test', locationIds: [], familyIds: [kid.family], memberId: null, canFinance: false, exp: 9e9 } as Actor);
const book = (kid: Kid, asOf: string) => enforceRegistration(w.pool as any, { actor: parent(kid), memberId: kid.member, locationId: 'waunakee', targetKind: 'class', targetId: SESSION, asOf });

test('before and on the last day the student books with no card; the next day the card rule is back', async () => {
  const kid = await w.kid({ card: false });
  assert.deepEqual((await gate(kid, '2027-01-05')).reasons, ['no_payment_method'], 'no date: the usual rule');
  await freeUntil(kid, LAST);

  for (const day of ['2027-01-05', '2027-01-19', LAST]) {
    const found = await gate(kid, day);
    assert.equal(found.allowed, true, day);
    assert.deepEqual(found.reasons, []);
    assert.equal(found.cardNotRequiredUntil, LAST);
    assert.equal(found.manualPayment, false, 'it is not pay-by-hand');
    assert.equal((await book(kid, day)).allowed, true);
  }
  for (const day of ['2027-01-21', '2027-03-01']) {
    const found = await gate(kid, day);
    assert.deepEqual(found.reasons, ['no_payment_method'], day);
    assert.equal(found.cardNotRequiredUntil, undefined);
    await assert.rejects(book(kid, day), (err: any) => err.code === 'no_payment_method' && err.message === 'Please update your payment method');
  }
  // A card saved meanwhile: the date is simply not needed, and is not reported as the reason.
  await w.card(kid.family, 'waunakee', kid.profile);
  const withCard = await gate(kid, '2027-01-05');
  assert.equal(withCard.allowed, true);
  assert.equal(withCard.cardNotRequiredUntil, undefined);
  assert.equal((await gate(kid, '2027-03-01')).allowed, true);
});

test('the date stays with its own student, its own family, and its own school', async () => {
  const kid = await w.kid({ card: false });
  const sibling = await w.kid({ card: false, family: kid.family });
  const stranger = await w.kid({ card: false });
  const unlinked = await w.kid({ card: false, family: kid.family });
  await w.pool.query('delete from membership_members where member_id = $1', [unlinked.member]);
  await freeUntil(kid, LAST);

  assert.equal((await gate(kid, '2027-01-10')).allowed, true);
  assert.deepEqual((await gate(sibling, '2027-01-10')).reasons, ['no_payment_method'], 'a sibling on another membership');
  assert.deepEqual((await gate(stranger, '2027-01-10')).reasons, ['no_payment_method'], 'another family');
  // A family member linked to no membership falls back to the family's memberships for pay-by-hand. Not for this,
  // even though one of them here (their own old one, now unlinked) is at this school.
  const loose = await gate(unlinked, '2027-01-10');
  assert.equal(loose.cardNotRequiredUntil, undefined);
  assert.deepEqual(loose.reasons, ['no_payment_method']);
  assert.deepEqual((await gate(kid, '2027-01-10', 'eastmad')).reasons, ['no_payment_method'], 'the same student booking at another school');
});

test('several memberships: every one of the student at that school must need no card', async () => {
  const kid = await w.kid({ card: false });
  await freeUntil(kid, LAST);
  const plan = await w.plan('waunakee', 'Second', 5000);
  const add = async (school: string, over: { manual?: boolean; until?: string | null; status?: string } = {}) => {
    const id = (await w.one(
      `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, manual_payment, gymdesk_member_id)
       values ($1, $2, $3, $4::membership_status, 'lvlup', '2026-06-01', '2026-06-01', $5, $6) returning id::text as id`,
      [kid.family, school, plan, over.status || 'active', over.manual === true, 'gd-extra-' + Math.random().toString(36).slice(2)],
    )).id as string;
    await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [id, kid.member]);
    if (over.until) await w.pool.query(`update memberships set ${COLUMN} = $2::date where id = $1`, [id, over.until]);
    return id;
  };
  const drop = async (id: string) => { await w.pool.query('delete from membership_members where membership_id = $1', [id]); await w.pool.query('delete from memberships where id = $1', [id]); };

  // A paying membership at another school does not take the free period away here, and does not get one there.
  const away = await add('eastmad');
  assert.equal((await gate(kid, '2027-01-10')).allowed, true);
  assert.deepEqual((await gate(kid, '2027-01-10', 'eastmad')).reasons, ['no_payment_method']);
  await drop(away);

  // A second paying membership at the same school still needs a card.
  const paying = await add('waunakee');
  assert.deepEqual((await gate(kid, '2027-01-10')).reasons, ['no_payment_method']);
  await drop(paying);

  // An ended one is not counted.
  const ended = await add('waunakee', { status: 'cancelled' });
  assert.equal((await gate(kid, '2027-01-10')).allowed, true);
  await drop(ended);

  // Two free periods: the earlier end is when a card is needed again.
  const shorter = await add('waunakee', { until: '2027-01-12' });
  assert.equal((await gate(kid, '2027-01-12')).cardNotRequiredUntil, '2027-01-12');
  assert.deepEqual((await gate(kid, '2027-01-13')).reasons, ['no_payment_method']);
  await drop(shorter);

  // Next to a pay-by-hand membership, neither needs a card until the date; after it the paying-by-card one does.
  await add('waunakee', { manual: true });
  assert.equal((await gate(kid, LAST)).allowed, true);
  assert.deepEqual((await gate(kid, '2027-01-21')).reasons, ['no_payment_method']);
});

test('past due still blocks during the free period', async () => {
  const kid = await w.kid({ card: false });
  await freeUntil(kid, LAST);
  await w.pool.query(
    `insert into billing_charge_ledger (membership_id, location_id, period_on, invoice_number, amount_cents, status, automatic_retries, needs_staff, retry_on)
     values ($1, 'waunakee', '2026-12-01', 'inv-sample-free', 6400, 'failed', 1, true, '2026-12-04')`, [kid.membership]);
  const found = await gate(kid, '2027-01-10');
  assert.equal(found.allowed, false);
  assert.deepEqual(found.reasons, ['past_due'], 'the missing card is excused, the debt is not');
  assert.equal(found.amountDue, 6400);
  await assert.rejects(book(kid, '2027-01-10'), (err: any) => err.code === 'past_due');
  assert.deepEqual((await gate(kid, '2027-01-21')).reasons, ['past_due', 'no_payment_method']);
});

test('the billing run charges, skips, and flags exactly as it does without the date', async () => {
  const shape = async (dated: boolean) => {
    await w.reset();
    const kids = [await w.kid(), await w.kid({ card: false }), await w.kid({ cash: true }), await w.kid({ dueOn: '2027-01-15' })];
    if (dated) for (const kid of kids) await freeUntil(kid, LAST);
    const order = new Map(kids.map((kid, at) => [kid.schedule, at]));
    const runs = [];
    for (const day of ['2027-01-01', '2027-01-04', '2027-01-15', '2027-01-21', '2027-02-01']) {
      const run = await w.at(day).run();
      runs.push(run.lines.map(line => [order.get(line.scheduleId), line.dueOn, line.status, (line as any).reason ?? null, line.tuitionCents, line.feeCents, line.totalCents]).sort());
    }
    const charges = w.charges.map(charge => [kids.findIndex(kid => kid.profile === charge.profile), charge.cents, charge.at]);
    const ledger = (await w.rows(`select membership_id::text as id, period_on::text as on, status, amount_cents from billing_charge_ledger order by 2, 1`))
      .map(row => [kids.findIndex(kid => kid.membership === row.id), row.on, row.status, Number(row.amount_cents)]).sort();
    const memberships = (await w.rows(`select id::text as id, status::text as status, manual_payment, autopay_method, next_bill_on::text as next from memberships`))
      .map(row => [kids.findIndex(kid => kid.membership === row.id), row.status, row.manual_payment, row.autopay_method, row.next]).sort();
    return { runs, charges, ledger, memberships };
  };
  const without = await shape(false);
  const withDate = await shape(true);
  assert.ok(without.charges.length >= 3, 'the plain run does charge');
  assert.deepEqual(withDate, without);
});

test('only the booking gate reads the column', () => {
  const src = join(root, '../src');
  const readers = readdirSync(src).filter(name => name.endsWith('.ts') && readFileSync(join(src, name), 'utf8').includes(COLUMN));
  assert.deepEqual(readers, ['registration-eligibility.ts']);
});

test('the migration is additive and runs twice; without the column the gate still answers', async () => {
  assert.equal(/\b(drop|delete|update|insert|truncate)\b/i.test(MIGRATION.replace(/^--.*$/gm, '')), false);
  const kid = await w.kid({ card: false });
  const carded = await w.kid();
  await freeUntil(kid, LAST);
  const before = await w.one(`select count(*)::int as n from memberships`);
  await w.pool.query(MIGRATION);
  await w.pool.query(MIGRATION);
  assert.equal((await w.one(`select ${COLUMN}::text as day from memberships where id = $1`, [kid.membership])).day, LAST, 'a second run keeps the date');
  assert.equal((await w.one(`select count(*)::int as n from memberships`)).n, before.n);
  const column = await w.one(`select data_type, is_nullable, column_default from information_schema.columns where table_name = 'memberships' and column_name = $1`, [COLUMN]);
  assert.deepEqual([column.data_type, column.is_nullable, column.column_default], ['date', 'YES', null]);

  // The new Worker on a database where the SQL has not run yet: same answers as today, no error.
  await w.pool.query(UNDO);
  await w.pool.query(UNDO);
  try {
    assert.deepEqual((await gate(kid, '2027-01-10')).reasons, ['no_payment_method']);
    assert.equal((await gate(carded, '2027-01-10')).allowed, true);
    await assert.rejects(book(kid, '2027-01-10'), (err: any) => err.code === 'no_payment_method');
    const run = await w.run();
    assert.equal(w.charges.filter(charge => charge.profile === carded.profile).length, 1);
    assert.ok(run.lines.length >= 1);
  } finally {
    await w.pool.query(MIGRATION);
  }
  assert.equal((await gate(kid, '2027-01-10')).cardNotRequiredUntil, undefined, 'the undo took the date with it');
});
