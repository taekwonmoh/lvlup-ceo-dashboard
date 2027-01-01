/**
 * What stops a wrong charge when the CRM takes over tuition: a payment GymDesk may still
 * collect, a card account that does not work, a school without its own login, and a family
 * whose default payment method nobody chose. Invented families, a fake card network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleBillingActions } from '../src/billing-actions.ts';
import { handleDailyRecurringBilling } from '../src/daily-recurring-billing.ts';
import { movedBills, planBillingRun } from '../src/billing-plan.ts';
import { endMembership, ensureBillingSchedule } from '../src/billing-schedule.ts';
import { listFailedPayments } from '../src/failed-payments.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_billing_guards_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => { await w.reset(); await w.pool.query('truncate billing_second_plans_ok'); });

const owner = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any;
const call = async (method: string, path: string, body: Record<string, unknown> = {}, env: Record<string, string> = {}, actor: any = owner) => {
  const url = new URL('http://x' + path);
  const parts = url.pathname.split('/').filter(Boolean);
  const ctx = { method, parts, search: url.searchParams, actor, body, pool: w.pool as any, env: { ...ENV, ...env } as any, deps: w.deps(), now: w.deps().now };
  return (await (parts[3] === 'runs' || parts[3] === 'run' ? handleDailyRecurringBilling : handleBillingActions)(ctx as any)).body as any;
};
const refuses = (promise: Promise<unknown>, code: string, words?: RegExp) => assert.rejects(promise, (err: any) => {
  assert.equal(err.code, code, err.message);
  if (words) assert.match(err.message, words);
  return true;
});
const decide = (kid: Kid, body: Record<string, unknown>) => call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, body);
const attention = () => call('GET', '/v1/admin/billing/attention');
/** What the page sends back: the GymDesk payments it showed for this bill, the open ones first. */
const shownFor = async (kid: Kid) => { const list = await attention(); return [...list.items, ...list.waiting].find((row: any) => row.scheduleId === kid.schedule); };
const seen = async (kid: Kid) => { const row = await shownFor(kid); return [...(row.gymdeskShows?.rows || []), ...row.gymdeskPaid.map(({ ref }: any) => ({ ref, status: 'paid' }))].map(({ ref, status }: any) => ({ ref, status })); };
const chargesFor = (kid: Kid) => w.charges.filter(charge => charge.profile === kid.profile).map(charge => charge.at);
const setStatus = (kid: Kid, status: string) => w.pool.query('update imported_payments set status = $2, imported_at = now() where gymdesk_member_id = $1', [kid.gymdesk, status]);

// ---------------------------------------------------------------------------
// A payment GymDesk may still collect
// ---------------------------------------------------------------------------

test('a bill waits for a person while GymDesk may still collect it, whatever word GymDesk uses', async () => {
  const words = ['pending', 'overdue', 'Declined', 'failed', 'held', 'processing', 'On Its Way', ''];
  const kids: Kid[] = [];
  for (const status of words) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
    kids.push(kid);
  }
  // What `over.status || 'paid'` turned an empty word into.
  await setStatus(kids[words.length - 1], '');
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines.filter(line => line.reason === 'gymdesk_pending' && line.status === 'decision').length, words.length);
  const waiting = (await attention()).waiting;
  assert.equal(waiting.length, words.length);
  const text = (kid: Kid) => waiting.find((line: any) => line.scheduleId === kid.schedule).reasonText;
  assert.match(text(kids[0]), /GymDesk shows a payment of \$100\.00 for Jan 1 as pending\./);
  assert.match(text(kids[6]), /with the status "on its way"/);
  assert.match(text(kids[7]), /with no status/);
  // It is still asked about when the bill is old, and it is not charged by itself after that.
  await w.through('2027-01-02', '2027-01-12');
  assert.equal(w.charges.length, 0);
  assert.equal((await attention()).items.filter((item: any) => /GymDesk shows a payment/.test(item.reasonText) && !item.note).length, words.length);
});

test('a canceled or void GymDesk row, one for another month, and one for something else hold nobody', async () => {
  const kids: Kid[] = [];
  for (const [on, over] of [
    ['2027-01-01', { status: 'canceled' }], ['2027-01-01', { status: 'cancelled' }], ['2027-01-01', { status: 'void' }], ['2027-01-01', { status: 'Voided' }],
    ['2026-11-30', { status: 'overdue' }], ['2026-12-15', { status: 'declined' }],
  ] as const) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, on, 10000, over);
    kids.push(kid);
  }
  const shirt = await w.kid();
  await w.gymdeskPaid(shirt, '2027-01-01', 10000, { status: 'pending' });
  await w.pool.query(`update imported_payments set kind = 'retail' where gymdesk_member_id = $1`, [shirt.gymdesk]);
  await w.run();
  assert.equal(w.charges.length, kids.length + 1);
  // A row left open in GymDesk holds its own month only.
  await setStatus(kids[0], 'overdue');
  await w.at('2027-02-01').run();
  assert.equal(chargesFor(kids[0]).length, 2);
});

test('a planned GymDesk payment before the start still closes the whole school', async () => {
  await w.pool.query('delete from imported_payments'); await w.pool.query('delete from import_runs');
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-31', 10000, { status: 'scheduled' });
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines[0].reason, 'gymdesk_payments_old');
});

test('charge now refuses until the person has seen what GymDesk shows, and both answers work', async () => {
  const paid = await w.kid();
  const here = await w.kid();
  for (const kid of [paid, here]) await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  const shown = (await attention()).waiting.find((line: any) => line.scheduleId === paid.schedule);
  assert.deepEqual(shown.openPayments.map((row: any) => [row.source, row.cents, row.on]), [['gymdesk', 10000, '2027-01-01']]);
  const done = await decide(paid, { action: 'paid', payment: `gymdesk:${shown.openPayments[0].ref}`, note: 'GymDesk collected it', dueOn: '2027-01-01' });
  assert.equal(done.status, 'settled');
  assert.equal((await decide(here, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01', gymdeskSeen: await seen(here) })).status, 'charged');
  assert.deepEqual([chargesFor(paid).length, chargesFor(here).length], [0, 1]);
  await setStatus(paid, 'paid');
  // Closed with that payment, so it does not pay February too, and nothing is said to be paid twice.
  await w.through('2027-01-02', '2027-02-01');
  assert.deepEqual([chargesFor(paid), chargesFor(here)], [['2027-02-01'], ['2027-01-01', '2027-02-01']]);
});

test('a page that did not know about the GymDesk payment cannot charge past it', async () => {
  const kid = await w.kid();
  const look = await call('GET', '/v1/admin/billing/preview?location=waunakee');
  assert.equal(look.totals.chargeCount, 1);
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await refuses(call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 }), 'preview_changed');
  await refuses(decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }), 'gymdesk_pending', /GymDesk shows a payment of \$100\.00/);
  assert.equal(w.charges.length, 0);
});

test('a payment that clears pays the bill, and one GymDesk gives up on lets it go', async () => {
  const clears = await w.kid();
  const drops = await w.kid();
  for (const kid of [clears, drops]) await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  await setStatus(clears, 'paid');
  await setStatus(drops, 'canceled');
  await w.at('2027-01-03').run();
  assert.deepEqual([await w.ledger(clears, '2027-01-01'), await w.ledger(drops, '2027-01-01')], ['settled', 'charged']);
});

test('a bill a person charged past GymDesk is not asked about again when the card is declined, until a newer file comes', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'declined' });
  await w.run();
  w.answers.set(kid.profile, ['decline']);
  assert.equal((await decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01', gymdeskSeen: await seen(kid) })).status, 'declined');
  // The next file has the same row in it.
  await setStatus(kid, 'Declined');
  await w.at('2027-01-04').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');

  const other = await w.kid({ dueOn: '2027-01-04' });
  w.answers.set(other.profile, ['decline']);
  await w.run();
  await w.gymdeskPaid(other, '2027-01-05', 10000, { status: 'pending' });
  await w.at('2027-01-07').run();
  assert.equal(chargesFor(other).length, 1);
  assert.match((await attention()).items.find((item: any) => item.scheduleId === other.schedule).note, /as pending/);
});

test('with two plans, only the one GymDesk may still collect waits', async () => {
  const kid = await w.kid({ planName: 'Standard' });
  const extra = await w.kid({ family: kid.family, planName: 'Fitboxing', cents: 5000, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [extra.membership, kid.member]);
  await w.pool.query('update imported_billing_schedules set gymdesk_member_id = $2 where id = $1', [extra.schedule, kid.gymdesk]);
  await decide(kid, { action: 'both_right' });
  await w.gymdeskPaid(kid, '2027-01-01', 5000, { status: 'pending' });
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10000]);
});

const january = async (kid: Kid) => (await attention()).items.find((item: any) => item.scheduleId === kid.schedule);
const chargeItem = (item: any) => call('POST', `/v1/admin/billing/items/${item.id}/retry`, { action: 'charge_now', confirm: true, expectedCents: item.chargeNow.totalCents });

test('a bill GymDesk gives up on after the late limit can be charged from the page, once', async () => {
  const canceled = await w.kid();
  const gone = await w.kid();
  for (const kid of [canceled, gone]) await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'overdue' });
  await w.through('2027-01-01', '2027-01-07');
  await refuses(chargeItem({ ...(await january(canceled)), chargeNow: { totalCents: 10000 } }), 'gymdesk_pending', /as overdue/);
  await setStatus(canceled, 'canceled');
  await w.pool.query('delete from imported_payments where gymdesk_member_id = $1', [gone.gymdesk]);
  await w.at('2027-01-08').run();
  assert.equal(w.charges.length, 0, 'it is a week late, so a person decides');
  for (const kid of [canceled, gone]) {
    const item = await january(kid);
    assert.equal(item.gymdeskShows, null);
    assert.match(item.reasonText, /does not hold the bill any more\. Look in GymDesk for a new try before you charge it here\./);
    assert.equal((await chargeItem(item)).status, 'charged');
  }
  await w.through('2027-01-09', '2027-02-02');
  for (const kid of [canceled, gone]) assert.deepEqual(chargesFor(kid), ['2027-01-08', '2027-02-01']);
});

const siblings = async (status: string) => {
  const one = await w.kid();
  const two = await w.kid({ family: one.family, card: false });
  await w.gymdeskPaid(one, '2027-01-01', 20000, { status });
  return [one, two];
};
const januarys = async (kid: Kid) => (await w.item(kid, '2027-01-01'))?.status;

test('one open GymDesk payment for two siblings holds both, and what one does not use still holds the other', async () => {
  const [one, two] = await siblings('pending');
  await w.run();
  assert.equal(w.charges.length, 0);
  const waiting = (await attention()).waiting;
  assert.deepEqual(waiting.map((line: any) => [line.reason, line.gymdeskShows.cents]), [['gymdesk_pending', 20000], ['gymdesk_pending', 20000]]);
  const ref = waiting[0].gymdeskShows.rows[0].ref;
  // The one the payment is not filed under is answered first.
  await decide(two, { action: 'paid', payment: `gymdesk:${ref}`, note: 'GymDesk collected it', dueOn: '2027-01-01' });
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 0);
  const left = (await attention()).waiting[0];
  assert.deepEqual([left.scheduleId, left.openPayments[0].cents], [one.schedule, 10000]);
  // Paid in the next file, before anybody answered the other one.
  await setStatus(one, 'paid');
  await w.at('2027-01-03').run();
  assert.equal(w.charges.length, 0);
  assert.equal((await attention()).waiting[0].reason, 'gymdesk_unclear');
  await decide(one, { action: 'paid', payment: `gymdesk:${ref}`, note: 'The same payment', dueOn: '2027-01-01' });
  await w.through('2027-01-04', '2027-02-01');
  assert.deepEqual([await januarys(one), await januarys(two)], ['settled', 'settled']);
  assert.deepEqual(w.charges.map(charge => charge.at), ['2027-02-01', '2027-02-01']);
  assert.equal((await attention()).paidTwice.length, 0);
});

test('charging one sibling here does not let the other one go by itself, and a canceled payment lets both go', async () => {
  const [one, two] = await siblings('overdue');
  await w.run();
  assert.equal((await decide(one, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01', gymdeskSeen: await seen(one) })).status, 'charged');
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 1);
  await refuses(decide(two, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }), 'gymdesk_pending');
  await setStatus(one, 'canceled');
  await w.at('2027-01-03').run();
  assert.deepEqual([w.charges.length, await januarys(two)], [2, 'charged']);
});

test('a student\'s own open payment does not hold a brother or sister', async () => {
  const one = await w.kid();
  const two = await w.kid({ family: one.family, card: false, cents: 5000 });
  const three = await w.kid({ family: one.family, card: false, cents: 5000 });
  await w.gymdeskPaid(one, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  assert.deepEqual([await januarys(one), await januarys(two), await januarys(three)], [undefined, 'charged', 'charged']);
  // Its own bill is closed now. The payment is used up, and holds nobody else.
  const shown = (await attention()).waiting[0];
  await decide(one, { action: 'paid', payment: `gymdesk:${shown.openPayments[0].ref}`, note: 'GymDesk collected it', dueOn: '2027-01-01' });
  assert.equal((await attention()).waiting.length, 0);
});

test('a month closed as collected by GymDesk is asked about again when GymDesk says it did not go through', async () => {
  const said = await w.kid();
  const bounced = await w.kid();
  const knew = await w.kid();
  await w.gymdeskPaid(said, '2027-01-01', 10000, { status: 'pending' });
  await w.gymdeskPaid(bounced, '2027-01-01', 10000);
  await w.gymdeskPaid(knew, '2027-01-01', 10000, { status: 'declined' });
  await w.run();
  for (const kid of [said, knew]) {
    const shown = (await attention()).waiting.find((line: any) => line.scheduleId === kid.schedule);
    await decide(kid, { action: 'paid', payment: `gymdesk:${shown.openPayments[0].ref}`, note: 'GymDesk collected it', dueOn: '2027-01-01' });
  }
  await w.at('2027-01-04').run();
  assert.equal((await attention()).items.length, 0);
  // The next file.
  await setStatus(said, 'Declined');
  await setStatus(bounced, 'overdue');
  await setStatus(knew, 'declined');
  await w.at('2027-01-05').run();
  assert.equal(w.charges.length, 0, 'never charged by itself');
  assert.equal(await january(knew), undefined, 'the person saw that word already');
  for (const kid of [said, bounced]) {
    const item = await january(kid);
    assert.match(item.reasonText, /closed as collected by GymDesk\. GymDesk now shows a payment of \$100\.00 for Jan 1 as (declined|overdue), so the month is open again/);
    assert.equal(item.note, null, 'one text, not two');
    assert.equal(item.totalCents, 10000);
    assert.equal(await w.ledger(kid, '2027-01-01'), 'failed');
    // GymDesk may try a declined one again, so the same two answers are asked for.
    assert.ok(item.gymdeskShows);
  }
  const again = await january(said);
  await call('POST', `/v1/admin/billing/items/${again.id}/resolve`, { action: 'paid_elsewhere', note: 'GymDesk collected it', payment: `gymdesk:${again.gymdeskShows.rows[0].ref}` });
  await setStatus(bounced, 'canceled');
  await w.at('2027-01-06').run();
  assert.equal(await january(said), undefined);
  assert.equal((await chargeItem(await january(bounced))).status, 'charged');
  await w.through('2027-01-07', '2027-02-01');
  assert.deepEqual([said, bounced, knew].map(chargesFor), [['2027-02-01'], ['2027-01-06', '2027-02-01'], ['2027-02-01']]);
});

test('a GymDesk payment that only doubled one taken at the desk opens nothing when it is voided', async () => {
  const kid = await w.kid();
  await w.deskPaid(kid.family, '2027-01-01', 10000);
  await w.run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'settled');
  await w.gymdeskPaid(kid, '2027-01-01', 10000);
  const ref = (await w.one('select gymdesk_ref as ref from imported_payments where gymdesk_member_id = $1', [kid.gymdesk])).ref;
  await w.pool.query(`update recurring_billing_items set settled_with = settled_with || $1::jsonb`, [JSON.stringify([{ source: 'gymdesk', ref, cents: 10000 }])]);
  await setStatus(kid, 'void');
  await w.at('2027-01-02').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'settled');
});

// ---------------------------------------------------------------------------
// An open GymDesk payment beside something else the bill waits for
// ---------------------------------------------------------------------------

const row = async (kid: Kid) => (await shownFor(kid)) as any;
const charge = async (kid: Kid, over: Record<string, unknown> = {}) => {
  const shown = await row(kid);
  const body = { action: 'charge_now', confirm: true, expectedCents: shown.chargeNow.totalCents, ...over };
  return shown.id ? call('POST', `/v1/admin/billing/items/${shown.id}/retry`, body) : decide(kid, { ...body, dueOn: shown.dueOn });
};
/** Nobody is charged past it: not by a page that showed nothing, one that says yes without naming it, one that showed another payment, or one that showed an older word. */
const guarded = async (kid: Kid, words: RegExp) => {
  const before = w.charges.length;
  const shown = await row(kid);
  assert.match(`${shown.reasonText} ${shown.note || ''}`, words);
  const all = await seen(kid);
  for (const gymdeskSeen of [undefined, true, [], [null], [{ ref: 'gd-another', status: all[0].status }], all.map((one: any) => ({ ...one, status: 'paid' })), all.slice(1)]) {
    await refuses(charge(kid, { gymdeskSeen }), 'gymdesk_pending', /GymDesk (now )?shows (a )?payments? of/);
  }
  assert.equal(w.charges.length, before);
};

/** Each one is what sits beside a payment of $100.00 for Jan 1 that GymDesk has open. */
const BESIDE: Array<[string, (kid: Kid) => Promise<unknown>, RegExp, number]> = [
  ['a paid part payment', kid => w.gymdeskPaid(kid, '2026-12-28', 3000), /as (pending|overdue).*different amount/, 10000],
  ['a paid one of another amount', kid => w.gymdeskPaid(kid, '2027-01-01', 12500), /as (pending|overdue).*different amount/, 10000],
  ['a part taken at the desk', kid => w.deskPaid(kid.family, '2027-01-01', 4000), /as (pending|overdue).*paid part/, 6000],
];
for (const [name, add, words, owed] of BESIDE) {
  for (const status of ['pending', 'overdue']) {
    for (const first of ['the open one', 'the other one']) {
      test(`${name} beside a ${status} payment, ${first} loaded first: nobody charges past it without seeing it`, async () => {
        const kid = await w.kid();
        const open = () => w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
        for (const step of first === 'the open one' ? [open, () => add(kid)] : [() => add(kid), open]) await step();
        await w.run();
        assert.equal(w.charges.length, 0);
        await guarded(kid, words);
        // The same once the bill is old and on the list by itself.
        await w.through('2027-01-02', '2027-01-08');
        assert.equal(w.charges.length, 0);
        await guarded(kid, /as (pending|overdue)/);
        assert.equal((await row(kid)).chargeNow.totalCents, owed);
        assert.equal((await charge(kid, { gymdeskSeen: await seen(kid) })).status, 'charged');
        assert.deepEqual(w.charges.map(one => one.cents), [owed]);
      });
    }
  }
}

test('an open payment that comes in after the other one was already on the list is shown, and asked about', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2026-12-28', 3000);
  await w.run();
  assert.equal((await row(kid)).gymdeskShows, null);
  const old = (await row(kid)).chargeNow.totalCents;
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await refuses(decide(kid, { action: 'charge_now', confirm: true, expectedCents: old, dueOn: '2027-01-01' }), 'gymdesk_pending', /as pending/);
  await guarded(kid, /as pending/);
});

for (const order of [['pending', 'overdue'], ['overdue', 'pending']]) {
  test(`two open payments for one bill, ${order.join(' then ')}: both are shown, and seeing one is not enough`, async () => {
    const kid = await w.kid();
    for (const status of order) await w.gymdeskPaid(kid, status === 'pending' ? '2027-01-01' : '2027-01-02', 10000, { status });
    await w.run();
    const shown = await row(kid);
    assert.deepEqual(shown.gymdeskShows.rows.map((one: any) => [one.status, one.cents, one.on]), [['pending', 10000, '2027-01-01'], ['overdue', 10000, '2027-01-02']]);
    assert.match(shown.reasonText, /payments of \$100\.00 for Jan 1 as pending and \$100\.00 for Jan 2 as overdue\. It may still collect them/);
    await guarded(kid, /as pending and .* as overdue/);
    for (const one of await seen(kid)) await refuses(charge(kid, { gymdeskSeen: [one] }), 'gymdesk_pending');
    assert.equal((await charge(kid, { gymdeskSeen: await seen(kid) })).status, 'charged');
  });
}

test('one open payment for two siblings is shown on both, also when one of them has a paid part beside it', async () => {
  for (const first of ['open', 'part']) {
    await w.reset();
    const one = await w.kid();
    const two = await w.kid({ family: one.family, card: false });
    const steps = [() => w.gymdeskPaid(one, '2027-01-01', 20000, { status: 'pending' }), () => w.gymdeskPaid(two, '2026-12-29', 3000)];
    for (const step of first === 'open' ? steps : steps.reverse()) await step();
    await w.run();
    assert.equal(w.charges.length, 0);
    await guarded(one, /\$200\.00 for Jan 1 as pending/);
    await guarded(two, /\$200\.00 for Jan 1 as pending.*different amount/);
  }
});

test('a sibling still waits for the family payment when the other child\'s month was paid at the desk', async () => {
  const one = await w.kid({ cents: 10000 });
  const two = await w.kid({ family: one.family, card: false, cents: 9000 });
  await w.deskPaid(one.family, '2027-01-01', 10000, { memberId: one.member });
  await w.gymdeskPaid(one, '2027-01-01', 19000, { status: 'pending' });
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(await januarys(one), 'settled');
  await guarded(two, /\$190\.00 for Jan 1 as pending/);
});

test('two plans: an open payment for both is shown on both, beside a paid part', async () => {
  const kid = await w.kid({ planName: 'Standard' });
  const extra = await w.kid({ family: kid.family, planName: 'Fitboxing', cents: 5000, card: false });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [extra.membership, kid.member]);
  await w.pool.query('update imported_billing_schedules set gymdesk_member_id = $2 where id = $1', [extra.schedule, kid.gymdesk]);
  await decide(kid, { action: 'both_right' });
  await w.gymdeskPaid(kid, '2026-12-28', 3000);
  await w.gymdeskPaid(kid, '2027-01-01', 15000, { status: 'overdue' });
  await w.run();
  assert.equal(w.charges.length, 0);
  for (const one of [kid, extra]) await guarded(one, /\$150\.00 for Jan 1 as overdue/);
});

test('a payment that was sent back or is disputed is still not charged from the page, and says what GymDesk shows', async () => {
  for (const reason of ['payment_returned', 'payment_disputed']) {
    await w.reset();
    const kid = await w.kid();
    await w.run();
    await w.pool.query(`update recurring_billing_items set status = 'declined', needs_staff = true, reason = $1 where schedule_id = $2`, [reason, kid.schedule]);
    await w.pool.query(`update billing_charge_ledger set status = 'failed' where membership_id = $1`, [kid.membership]);
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
    const shown = await row(kid);
    assert.equal(shown.chargeNow, null, reason);
    assert.match(`${shown.reasonText} ${shown.note}`, /as pending/);
  }
});

// ---------------------------------------------------------------------------
// A month closed as collected by GymDesk, and what GymDesk says later
// ---------------------------------------------------------------------------

test('any word that is not paid and not waiting opens the month again, for a person', async () => {
  const words = ['Returned', 'Rejected', 'Refunded', 'Disputed', 'Charged back', 'Chargeback', 'NSF', '', ' Declined '];
  const bills: Array<[string, Kid]> = [];
  for (const word of words) {
    // One a person closed, and one the CRM closed by itself because GymDesk said paid.
    for (const status of ['pending', 'paid']) {
      const kid = await w.kid();
      await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
      bills.push([word, kid]);
    }
  }
  await w.run();
  for (const line of (await attention()).waiting) {
    await call('POST', `/v1/admin/billing/schedules/${line.scheduleId}/decide`, { action: 'paid', dueOn: line.dueOn, note: 'GymDesk collected it', payment: `gymdesk:${line.gymdeskShows.rows[0].ref}` });
  }
  assert.equal((await w.one(`select count(*)::int as n from recurring_billing_items where status = 'settled'`)).n, bills.length);
  for (const [word, kid] of bills) await setStatus(kid, word);
  await w.through('2027-01-02', '2027-01-09');
  assert.equal(w.charges.length, 0, 'never charged by itself');
  const list = (await attention()).items;
  for (const [word, kid] of bills) {
    const item = list.find((one: any) => one.scheduleId === kid.schedule);
    assert.ok(item, `"${word}" opens it`);
    assert.equal(item.needsStaff, true);
    // One text. It names the word GymDesk has now, unless GymDesk gave the money back and collects nothing more.
    assert.match(item.reasonText, word === 'Refunded' ? /^This bill was closed as collected by GymDesk\. GymDesk does not show that payment as paid any more, .*so the month is open again\./
      : /^This bill was closed as collected by GymDesk\. GymDesk now shows a payment of \$100\.00 for Jan 1 .*so the month is open again\./);
    if (word.trim() && word !== 'Refunded') assert.ok(item.reasonText.toLowerCase().includes(word.trim().toLowerCase()), item.reasonText);
    assert.equal(item.note, null);
    assert.doesNotMatch(item.reasonText, /may still collect|did not go through/);
  }
});

test('a waiting word, a paid word, and a refund of only a part leave the month closed', async () => {
  const kids: Kid[] = [];
  for (const word of ['Scheduled', 'processing', 'On hold', 'Settled', 'approved']) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, '2027-01-01', 10000);
    kids.push(kid);
  }
  const part = await w.kid();
  await w.gymdeskPaid(part, '2027-01-01', 10000);
  await w.run();
  for (const [i, word] of ['Scheduled', 'processing', 'On hold', 'Settled', 'approved'].entries()) await setStatus(kids[i], word);
  await setStatus(part, 'refunded');
  await w.pool.query('update imported_payments set refunded_cents = 2000 where gymdesk_member_id = $1', [part.gymdesk]);
  await w.at('2027-01-02').run();
  assert.equal((await attention()).items.length, 0);
});

test('a month that came back says one thing, whatever GymDesk shows after that', async () => {
  const kid = await w.kid();
  await w.gymdeskPaid(kid, '2027-01-01', 10000);
  await w.run();
  await setStatus(kid, 'Declined');
  await w.at('2027-01-03').run();
  const texts: string[] = [];
  for (const word of ['Declined', 'pending', 'canceled']) {
    await setStatus(kid, word);
    const item = await row(kid);
    assert.equal(item.note, null);
    texts.push(item.reasonText);
  }
  assert.match(texts[0], /as declined, so the month is open again\. Make sure GymDesk will not try again\. Then charge it here\./);
  assert.match(texts[1], /as pending, so the month is open again\. Look it up in GymDesk first/);
  assert.match(texts[2], /does not show that payment as paid any more, so the month is open again\. Look in GymDesk for a new try before you charge it here\./);
  await setStatus(kid, 'pending');
  await guarded(kid, /as pending/);
});

// ---------------------------------------------------------------------------
// A GymDesk payment that is not where the bill is: moved, another school, a sibling
// ---------------------------------------------------------------------------

test('a bill GymDesk has a payment for cannot be moved away from it, and one it has none for can', async () => {
  for (const status of ['pending', 'overdue', 'declined']) {
    const kid = await w.kid();
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
    await refuses(decide(kid, { action: 'move_to', on: '2027-01-15', dueOn: '2027-01-01' }), 'gymdesk_pending', /Say first who collects this month\. Nothing was moved\./);
    assert.equal((await shownFor(kid)).canMove, false);
  }
  const other = await w.kid();
  await w.gymdeskPaid(other, '2027-01-01', 14000);
  await refuses(decide(other, { action: 'move_to', on: '2027-01-15', dueOn: '2027-01-01' }), 'gymdesk_pending', /\$140\.00 for Jan 1, a different amount/);
  const paid = await w.kid();
  await w.gymdeskPaid(paid, '2027-01-01', 10000);
  await refuses(decide(paid, { action: 'move_to', on: '2027-01-15', dueOn: '2027-01-01' }), 'already_paid', /Nothing was moved/);
  const free = await w.kid();
  assert.equal((await decide(free, { action: 'move_to', on: '2027-01-15', dueOn: '2027-01-01' })).status, 'moved');
  await w.through('2027-01-01', '2027-01-20');
  assert.deepEqual(w.charges.map(charge => [charge.profile, charge.at]), [[free.profile, '2027-01-15']]);
});

for (const status of ['pending', 'paid']) {
  test(`a bill moved before GymDesk's ${status} payment was loaded waits for a person on the new day`, async () => {
    const kid = await w.kid();
    // Moved two times. Both old days count.
    await decide(kid, { action: 'move_to', on: '2027-01-08', dueOn: '2027-01-01' });
    await decide(kid, { action: 'move_to', on: '2027-01-20', dueOn: '2027-01-08' });
    await w.gymdeskPaid(kid, '2026-12-31', 10000, { status });
    await w.through('2027-01-02', '2027-01-28');
    assert.equal(w.charges.length, 0);
    const listed = await shownFor(kid);
    assert.equal(listed.dueOn, '2027-01-20');
    assert.match([listed.reasonText, listed.note].join(' '), status === 'paid' ? /GymDesk took \$100\.00 for Dec 31, around the day this bill was moved from/ : /\$100\.00 for Dec 31 as pending/);
    await w.at('2027-02-20').run();
    assert.deepEqual(chargesFor(kid), ['2027-02-20'], 'only that month waits');
  });
}

test('a moved bill that was charged is told about when GymDesk took the old day after all', async () => {
  const kid = await w.kid();
  await decide(kid, { action: 'move_to', on: '2027-01-15', dueOn: '2027-01-01' });
  await w.through('2027-01-02', '2027-01-15');
  assert.deepEqual(chargesFor(kid), ['2027-01-15']);
  assert.equal((await attention()).paidTwice.length, 0);
  await w.gymdeskPaid(kid, '2027-01-01', 10000);
  assert.deepEqual((await attention()).paidTwice.map((one: any) => [one.scheduleId, one.dueOn, one.gymdeskOn]), [[kid.schedule, '2027-01-15', '2027-01-01']]);
});

test('a six month bill moved two months later is still compared with the day it was due', async () => {
  const [held, charged] = [await w.kid({ cadence: 'every_6_months', cents: 60000 }), await w.kid({ cadence: 'every_6_months', cents: 60000 })];
  for (const kid of [held, charged]) await decide(kid, { action: 'move_to', on: '2027-03-01', dueOn: '2027-01-01' });
  await w.gymdeskPaid(held, '2027-01-01', 60000);
  await w.at('2027-03-01').run();
  assert.deepEqual(w.charges.map(charge => charge.profile), [charged.profile]);
  await w.gymdeskPaid(charged, '2027-01-01', 60000);
  assert.deepEqual((await attention()).paidTwice.map((one: any) => one.scheduleId), [charged.schedule]);
});

test('a bill moved a whole month ahead does not wait for the payment of the month before', async () => {
  const kid = await w.kid();
  await decide(kid, { action: 'move_to', on: '2027-02-01', dueOn: '2027-01-01' });
  await w.gymdeskPaid(kid, '2027-01-01', 10000);
  await w.at('2027-02-01').run();
  assert.deepEqual(chargesFor(kid), ['2027-02-01']);
  assert.equal((await attention()).paidTwice.length, 0);
});

test('a sibling still waits after the other child\'s card was declined here and GymDesk collected it after all', async () => {
  const [one, two] = await siblings('pending');
  await w.run();
  w.answers.set(one.profile, ['decline']);
  await charge(one, { gymdeskSeen: await seen(one) });
  await w.pool.query(`update imported_payments set status = 'overdue', imported_at = '2027-01-03 05:00-06' where gymdesk_member_id = $1`, [one.gymdesk]);
  await w.at('2027-01-03').run();
  const item = await shownFor(one);
  await call('POST', `/v1/admin/billing/items/${item.id}/resolve`, { action: 'paid_elsewhere', note: 'GymDesk collected it', payment: `gymdesk:${item.gymdeskShows.rows[0].ref}` });
  const tries = w.charges.length;
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, tries);
  assert.equal(await januarys(two) === 'charged', false);
  await guarded(two, /as overdue/);
});

test('siblings with a part paid at the desk: what the family payment still holds for the first is there after five days', async () => {
  const one = await w.kid({ cents: 17900 });
  const two = await w.kid({ family: one.family, card: false, cents: 9000 });
  await w.gymdeskPaid(one, '2027-01-01', 26900, { status: 'pending' });
  await w.deskPaid(one.family, '2027-01-01', 2000);
  await w.run();
  const owing = (await Promise.all([one, two].map(async kid => ({ kid, row: await shownFor(kid) }))));
  const whole = owing.find(({ row }) => row.chargeNow.totalCents === 9000)!;
  await charge(whole.kid, { gymdeskSeen: await seen(whole.kid) });
  const left = owing.find(one => one !== whole)!.kid;
  await w.through('2027-01-02', '2027-01-09');
  await guarded(left, /as pending/);
  assert.equal(w.charges.length, 1);
});

test('a paid GymDesk payment of another amount is named beside a part paid at the desk, and an old page cannot charge past it', async () => {
  const kid = await w.kid();
  await w.deskPaid(kid.family, '2027-01-01', 4000);
  await w.run();
  const old = await shownFor(kid);
  assert.deepEqual([old.reason, old.gymdeskPaid], ['partial_payment', []]);
  await w.gymdeskPaid(kid, '2027-01-01', 14000);
  const now = await shownFor(kid);
  assert.equal(now.reason, 'partial_payment');
  assert.match(now.reasonText, /paid part of what is due\. GymDesk took \$140\.00 for Jan 1, a different amount than this bill/);
  await refuses(charge(kid, {}), 'gymdesk_pending', /\$140\.00 for Jan 1/);
  assert.equal(w.charges.length, 0);
  assert.equal((await charge(kid, { gymdeskSeen: await seen(kid) })).status, 'charged');
});

test('a student who changed schools and was charged at the new one is told about when GymDesk took it at the old one', async () => {
  const kid = await w.kid();
  await w.pool.query(`update imported_billing_schedules set location_id = 'eastmad', merchant_location_id = 'eastmad' where id = $1`, [kid.schedule]);
  await w.pool.query(`update memberships set location_id = 'eastmad' where id = $1`, [kid.membership]);
  await w.pool.query(`insert into membership_transfers (membership_id, from_location_id, to_location_id, effective_on, applied_at) values ($1, 'waunakee', 'eastmad', '2026-12-30', now())`, [kid.membership]);
  await w.card(kid.family, 'eastmad', '83100002');
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.profile), ['83100002']);
  await w.gymdeskPaid(kid, '2027-01-01', 10000);
  assert.deepEqual((await attention()).paidTwice.map((one: any) => [one.scheduleId, one.dueOn]), [[kid.schedule, '2027-01-01']]);
});

test('Failed payments does not promise a next try for a declined bill that waits for an answer about GymDesk', async () => {
  const [waits, tries] = await manyKids(2, 'decline');
  await w.run();
  await w.gymdeskPaid(waits, '2027-01-01', 14000);
  const list = await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], w.deps().now!);
  const next = (kid: Kid) => list.payments.find((one: any) => one.memberId === kid.member)!.nextText;
  assert.equal(next(waits), 'Waits for an answer about GymDesk');
  assert.notEqual(next(tries), 'Waits for an answer about GymDesk');
});

for (const status of ['pending', 'paid']) {
  test(`a student who changed schools: GymDesk's ${status} payment at the old school is asked about at the new one`, async () => {
    const kid = await w.kid();
    const stranger = await w.kid({ location: 'eastmad', planName: 'Other' });
    // The same GymDesk number at another school is another student.
    await w.pool.query('update imported_billing_schedules set gymdesk_member_id = $1 where id = $2', [kid.gymdesk, stranger.schedule]);
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
    await w.pool.query(`update imported_billing_schedules set location_id = 'eastmad', merchant_location_id = 'eastmad' where id = $1`, [kid.schedule]);
    await w.pool.query(`update memberships set location_id = 'eastmad' where id = $1`, [kid.membership]);
    await w.card(kid.family, 'eastmad', '83100001');
    await w.run();
    assert.deepEqual(w.charges.map(charge => charge.profile), [stranger.profile]);
    const listed = await shownFor(kid);
    assert.match(listed.reasonText, status === 'paid' ? /GymDesk took \$100\.00 for Jan 1, at the school this student was at before/ : /as pending/);
    assert.equal((await attention()).paidTwice.length, 0);
  });
}

/** The desk cancels a student and enrolls the same one again with a new plan, made here. GymDesk only knows the old one. */
const again = async (over: { kid?: Kid; cents?: number; firstBillOn?: string; location?: string } = {}) => {
  const old = over.kid || await w.kid();
  const [location, cents, first] = [over.location || 'waunakee', over.cents ?? 11900, over.firstBillOn || '2027-01-01'];
  await endMembership(w.pool as any, { membershipId: old.membership, endsOn: '2026-12-25', today: '2026-12-25' });
  const membership = (await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method) values ($1, $2, $3, 'active', 'lvlup', '2026-12-26', $4::date, $4::date, 'card') returning id::text as id`,
    [old.family, location, await w.plan(location, 'Leadership', cents), first])).id as string;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, old.member]);
  const schedule = (await ensureBillingSchedule(w.pool as any, { membershipId: membership, amountCents: cents, cadence: 'monthly', firstBillOn: first }))!;
  return { old, now: { ...old, membership, schedule } as Kid };
};

for (const status of ['pending', 'overdue', 'paid']) {
  test(`a student canceled and enrolled again waits while GymDesk's payment for the old plan is ${status}`, async () => {
    const { old, now } = await again();
    await w.gymdeskPaid(old, '2027-01-01', 10000, { status });
    await w.run();
    assert.equal(w.charges.length, 0);
    const listed = await shownFor(now);
    assert.match(listed.reasonText, status === 'paid' ? /GymDesk took \$100\.00 for Jan 1, a different amount/ : new RegExp(`\\$100\\.00 for Jan 1 as ${status}`));
    await refuses(charge(now), 'gymdesk_pending', /\$100\.00 for Jan 1/);
    assert.equal((await charge(now, { gymdeskSeen: await seen(now) })).status, 'charged');
    await w.pool.query(`update imported_payments set status = 'paid' where gymdesk_member_id = $1`, [old.gymdesk]);
    assert.deepEqual((await attention()).paidTwice.map((one: any) => [one.scheduleId, one.dueOn, one.gymdeskCents]), [[now.schedule, '2027-01-01', 10000]]);
    await w.through('2027-01-02', '2027-02-01');
    assert.deepEqual(chargesFor(now), ['2027-01-01']);
    assert.match((await shownFor(now)).reasonText, /GymDesk also took a payment for a month that was already paid here/);
  });
}

test('a student canceled and enrolled again: a payment loaded after the charge is on the paid twice list, and another month holds nothing', async () => {
  const [late, months, moved] = [await again(), await again(), await again({ location: 'eastmad' })];
  await w.card(moved.now.family, 'eastmad', '83100009');
  await w.gymdeskPaid(months.old, '2026-12-15', 10000, { status: 'overdue' });
  await w.gymdeskPaid(months.old, '2026-12-01', 10000);
  await w.run();
  assert.deepEqual(w.charges.map(row => row.profile).sort(), [late.now.profile, months.now.profile, '83100009'].sort());
  assert.deepEqual((await attention()).paidTwice, []);
  for (const { old } of [late, moved]) await w.gymdeskPaid(old, '2027-01-02', 10000);
  assert.deepEqual((await attention()).paidTwice.map((one: any) => one.scheduleId).sort(), [late.now.schedule, moved.now.schedule].sort());
});

test('a student canceled at one school and enrolled again at another waits for the open payment at the old one', async () => {
  const { old, now } = await again({ location: 'eastmad' });
  await w.card(now.family, 'eastmad', '83100008');
  await w.gymdeskPaid(old, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.match((await shownFor(now)).reasonText, /as pending/);
});

test('one open GymDesk payment for the family holds the child who was enrolled again too, and a sibling\'s own payment does not', async () => {
  const one = await w.kid({ cents: 17900 });
  const { now } = await again({ kid: await w.kid({ family: one.family, card: false, cents: 9000 }), cents: 11900 });
  const other = await w.kid();
  const { now: free } = await again({ kid: await w.kid({ family: other.family, card: false, cents: 9000 }), cents: 11900 });
  await w.gymdeskPaid(one, '2027-01-01', 26900, { status: 'pending' });
  await w.gymdeskPaid(other, '2027-01-01', 10000, { status: 'pending' });
  await w.run();
  for (const kid of [one, now, other]) assert.match((await shownFor(kid)).reasonText, /as pending/);
  assert.equal(await shownFor(free), undefined);
  assert.deepEqual(w.charges.map(row => [row.profile, row.cents]), [[other.profile, 11900]]);
});

const freeze = (kid: Kid, startOn: string, endOn: string, billingMode: string) => w.call(w.login(), 'POST', `/v1/memberships/${kid.membership}/freeze`, { startOn, endOn, reason: 'medical', billingMode });

for (const status of ['pending', 'paid']) {
  test(`a hold that moves a bill by days: GymDesk's ${status} payment around the old day holds it on the new day`, async () => {
    const [kid, free] = [await w.kid(), await w.kid()];
    for (const one of [kid, free]) assert.equal((await freeze(one, '2026-12-31', '2027-01-15', 'shift')).status, 201);
    assert.equal(await w.nextBill(kid), '2027-01-17');
    await w.gymdeskPaid(kid, '2027-01-01', 10000, { status });
    await w.through('2027-01-01', '2027-01-17');
    assert.deepEqual(w.charges.map(row => [row.profile, row.at]), [[free.profile, '2027-01-17']]);
    const listed = await shownFor(kid);
    assert.equal(listed.canMove, false);
    assert.match(listed.reasonText, status === 'paid' ? /while this student was on hold.*GymDesk took \$100\.00 for Jan 1, around the day this bill was moved from/ : /\$100\.00 for Jan 1 as pending/);
    await refuses(charge(kid), 'gymdesk_pending', /\$100\.00 for Jan 1/);
    // Answered once, and February is charged by itself.
    await decide(kid, { action: 'paid', payment: `gymdesk:${listed.openPayments[0].ref}`, note: 'GymDesk collected it', dueOn: '2027-01-17' });
    await w.pool.query(`update imported_payments set status = 'paid' where gymdesk_member_id = $1`, [kid.gymdesk]);
    await w.through('2027-01-18', '2027-02-17');
    assert.deepEqual(chargesFor(kid), ['2027-02-17']);
    assert.deepEqual((await attention()).paidTwice, []);
  });
}

test('the old days of a bill are kept when staff and holds move it in turn, and a hold the run itself works out counts', async () => {
  const kid = await w.kid();
  await decide(kid, { action: 'move_to', on: '2027-01-05', dueOn: '2027-01-01' });
  assert.equal((await freeze(kid, '2027-01-04', '2027-01-20', 'shift')).status, 201);
  assert.equal(await w.nextBill(kid), '2027-01-22');
  const daysOf = async (one: Kid, day: string) => [...(await movedBills(w.pool as any, [one.schedule])).get(`${one.schedule}:${day}`) || []].sort();
  assert.deepEqual(await daysOf(kid, '2027-01-22'), ['2027-01-01', '2027-01-05']);
  // The hold was a day of its own, so it stays however far staff move the bill after that.
  await decide(kid, { action: 'move_to', on: '2027-02-10', dueOn: '2027-01-22' });
  assert.deepEqual(await daysOf(kid, '2027-02-10'), ['2027-01-01', '2027-01-05', '2027-01-22']);
  const ahead = await w.kid();
  await freeze(ahead, '2026-12-31', '2027-01-15', 'shift');
  await w.pool.query(`update holds set skipped_from = null, moved_to = null where membership_id = $1`, [ahead.membership]);
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = '2027-01-01' where id = $1`, [ahead.schedule]);
  await w.gymdeskPaid(ahead, '2027-01-01', 10000, { status: 'pending' });
  const plan = await planBillingRun(w.pool as any, { on: '2027-01-17', locationIds: ['waunakee'], scheduleIds: [ahead.schedule] });
  assert.deepEqual(plan.lines.map(line => [line.dueOn, line.action, line.reason]), [['2027-01-01', 'skip', 'on_hold'], ['2027-01-17', 'decide', 'gymdesk_pending']]);
});

test('a hold that keeps the billing day skips that month, so its GymDesk payment does not hold the next one', async () => {
  const kid = await w.kid();
  assert.equal((await freeze(kid, '2026-12-31', '2027-01-15', 'keep_day_prorate')).status, 201);
  const next = await w.nextBill(kid);
  assert.ok(next >= '2027-01-31', next);
  await w.gymdeskPaid(kid, '2027-01-01', 10000, { status: 'pending' });
  await w.through('2027-01-01', next);
  assert.deepEqual(chargesFor(kid), [next]);
});

test('a GymDesk payment of the same amount is not called a different amount', async () => {
  const kid = await w.kid();
  const parent = await w.kid({ family: kid.family, card: false, schedule: false });
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [parent.membership]);
  await w.gymdeskPaid(parent, '2027-01-01', 10000);
  await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal((await shownFor(kid)).reasonText, 'GymDesk took $100.00 for Jan 1 for this family. Check whether it was for this bill.');
  await w.gymdeskPaid(parent, '2026-12-31', 7000);
  assert.match((await shownFor(kid)).reasonText, /\$100\.00 for Jan 1 for this family\. .*\$70\.00 for Dec 31, a different amount than this bill\./);
});

test('Today does not tell the desk to call about a declined month GymDesk may still have', async () => {
  const [open, paid, call1] = await manyKids(3, 'decline');
  await w.run();
  const counts = async () => { const list = await listFailedPayments(w.pool as any, ENV as any, ['waunakee'], w.deps().now!); return [list.families, list.declinedFamilies]; };
  assert.deepEqual(await counts(), [3, 3]);
  await w.gymdeskPaid(open, '2027-01-01', 10000, { status: 'pending' });
  await w.gymdeskPaid(paid, '2027-01-01', 14000);
  assert.deepEqual(await counts(), [3, 1], 'they still need a look');
  await w.pool.query(`update imported_payments set status = 'canceled' where gymdesk_member_id = $1`, [open.gymdesk]);
  assert.deepEqual(await counts(), [3, 2]);
  assert.ok(call1);
});

test('an owner of one school is told whose answer it takes', async () => {
  const kid = await w.kid();
  const east = { ...owner, role: 'staff', email: 'east@example.test', locationIds: ['waunakee'] };
  const words = /Only an owner of every school can/;
  await refuses(call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'waive', note: 'x' }, {}, east), 'forbidden', words);
  await refuses(call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee' }, {}, east), 'forbidden', words);
});

test('a stop says whether the next run takes the rest, and says it once', async () => {
  await manyKids(2, null);
  await w.run({}, { budgetMs: 0 });
  const paused = await call('GET', '/v1/admin/billing/runs');
  assert.equal(paused.stopped.length, 0, 'today a pause for time continues, so it is not a stop that waits until tomorrow');
  assert.equal(paused.today.continuing, true);
  assert.equal(paused.today.leftoverCount, 2);
  for (const note of ['turned_off', 'school_turned_off:waunakee']) {
    await w.pool.query('update recurring_billing_runs set error_summary = $1', [note]);
    const [off] = (await call('GET', '/v1/admin/billing/runs')).stopped;
    assert.deepEqual([off.turnedOff, off.notReached], [true, 2], note);
    assert.doesNotMatch(off.text, /next run/);
  }
});

// ---------------------------------------------------------------------------
// A run of declines, or a wrong account
// ---------------------------------------------------------------------------

const manyKids = async (count: number, answer: 'decline' | 'gone' | 'inactive' | null, location = 'waunakee') => {
  const kids: Kid[] = [];
  for (let i = 0; i < count; i += 1) {
    const kid = await w.kid({ location });
    if (answer) w.answers.set(kid.profile, [answer]);
    kids.push(kid);
  }
  return kids;
};
const lastRun = async () => (await call('GET', '/v1/admin/billing/runs')).runs[0];

test('eight declines in a row stop that school for the run, and the rest stay ready', async () => {
  await manyKids(11, 'decline');
  const east = await w.kid({ location: 'eastmad' });
  const run = await w.run();
  assert.deepEqual([run.declinedCount, run.leftoverCount, run.chargedCount], [8, 3, 1]);
  assert.equal(await w.ledger(east, '2027-01-01'), 'charged');
  assert.match((await lastRun()).errorText, /Many payments in a row were declined/);
  // Not reached: no bill, no mark, and charged the next morning.
  assert.equal((await w.one(`select count(*)::int as n from recurring_billing_items where location_id = 'waunakee'`)).n, 8);
  w.answers.clear();
  const next = await w.at('2027-01-02').run();
  assert.equal(next.chargedCount, 3);
});

test('a run that stopped early says why and how many it left, until a later run gets past it', async () => {
  const stopped = async (actor: any = owner) => (await call('GET', '/v1/admin/billing/runs?limit=1', {}, {}, actor)).stopped;
  await manyKids(11, 'decline');
  await w.kid({ location: 'eastmad' });
  await w.run();
  const [stop, ...more] = await stopped();
  assert.equal(more.length, 0);
  assert.deepEqual([stop.locationId, stop.notReached, stop.runDate, stop.triggeredBy], ['waunakee', 3, '2027-01-01', 'cron']);
  assert.match(stop.text, /Many payments in a row were declined/);
  assert.equal((await stopped({ ...owner, role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['eastmad'] })).length, 0, 'another school is not told');
  // One bill charged by hand gets past nothing.
  const item = (await attention()).items[0];
  await call('POST', `/v1/admin/billing/items/${item.id}/retry`, { action: 'charge_now', confirm: true, expectedCents: item.chargeNow.totalCents });
  assert.equal((await stopped()).length, 1);
  w.answers.clear();
  // A run somebody starts for the school does, and its own answer says there was no stop.
  const look = await call('GET', '/v1/admin/billing/preview?location=waunakee');
  assert.equal(look.totals.chargeCount, 3, 'the ones not reached are on the list of who would be charged');
  const run = await call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 3, expectedCents: look.totals.totalCents });
  assert.deepEqual([run.chargedCount, run.stops], [3, []]);
  assert.equal((await stopped()).length, 0);
});

test('a run started from the page answers why it stopped, and the next morning run clears it', async () => {
  await manyKids(10, 'decline');
  const run = await call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 10, expectedCents: 100000 });
  assert.deepEqual(run.stops.map((stop: any) => [stop.locationId, stop.notReached]), [['waunakee', 2]]);
  assert.match(run.stops[0].text, /Many payments in a row were declined/);
  const top = (await call('GET', '/v1/admin/billing/runs')).stopped;
  assert.deepEqual(top.map((stop: any) => [stop.triggeredBy, stop.notReached]), [['manual', 2]]);
  await w.at('2027-01-02').run();
  assert.equal((await call('GET', '/v1/admin/billing/runs')).stopped.length, 0);
});

test('a morning run that never ended is told about, and one still going is not', async () => {
  await w.pool.query(`insert into recurring_billing_runs (run_date, mode, triggered_by, location_ids, started_at) values ('2027-01-01', 'live', 'cron', '{waunakee}', $1::timestamptz)`, [new Date(w.deps().now!.getTime() - 5 * 60000)]);
  const stopped = async () => (await call('GET', '/v1/admin/billing/runs')).stopped;
  assert.equal((await stopped()).length, 0);
  await w.pool.query('update recurring_billing_runs set started_at = $1::timestamptz', [new Date(w.deps().now!.getTime() - 60 * 60000)]);
  const [stop] = await stopped();
  assert.match(stop.text, /ended before it was done/);
  assert.equal(stop.locationId, 'waunakee', 'a run for one school names it');
});

test('a run that ran out of time is still told about at one school after another school was run', async () => {
  await manyKids(2, null);
  const east = await manyKids(2, null, 'eastmad');
  await w.run({}, { budgetMs: 0 });
  assert.equal(w.charges.length, 0);
  const body = async () => call('GET', '/v1/admin/billing/runs');
  assert.equal((await body()).today.continuing, true);
  assert.equal((await body()).today.leftoverCount, 4);
  const look = await call('GET', '/v1/admin/billing/preview?location=eastmad');
  await call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'eastmad', expectedCount: 2, expectedCents: look.totals.totalCents });
  assert.deepEqual([chargesFor(east[0]).length, chargesFor(east[1]).length], [1, 1]);
  assert.equal((await body()).today.continuing, true, 'Waunakee is still waiting for the continuation');
  await w.at('2027-01-02').run();
  assert.equal((await body()).today?.continuing || false, false);
});

test('a morning run for every school that never ended is told about until each school that bills was run', async () => {
  await manyKids(2, null);
  await manyKids(2, null, 'eastmad');
  await w.pool.query(`insert into recurring_billing_runs (run_date, mode, triggered_by, location_ids, started_at) values ('2027-01-01', 'live', 'cron', '{waunakee,eastmad,verona,deforest}', $1::timestamptz)`, [new Date(w.deps().now!.getTime() - 60 * 60000)]);
  const stopped = async () => (await call('GET', '/v1/admin/billing/runs')).stopped.length;
  const look = await call('GET', '/v1/admin/billing/preview?location=eastmad');
  await call('POST', '/v1/admin/billing/run', { dryRun: false, confirm: true, locationId: 'eastmad', expectedCount: 2, expectedCents: look.totals.totalCents });
  assert.equal(await stopped(), 1);
});

test('declines with a good charge between them do not stop the school', async () => {
  const kids = await manyKids(15, null);
  const order = (await w.rows(`select pp.payment_profile_id as id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id join payment_profiles pp on pp.family_id = ms.family_id order by ms.family_id, s.id`)).map(row => row.id);
  order.forEach((id, i) => { if (i !== 7) w.answers.set(id, ['decline']); });
  const run = await w.run();
  assert.deepEqual([kids.length, run.declinedCount, run.chargedCount, run.leftoverCount], [15, 14, 1, 0]);
});

for (const answer of ['gone', 'inactive'] as const) {
  test(`three ${answer === 'gone' ? 'records not found' : 'answers that the account does not work'} in a row stop the school, and no family is marked declined`, async () => {
    await w.pool.query('update recurring_billing_config set decline_notices = true');
    await manyKids(5, answer);
    const run = await w.run();
    assert.deepEqual([run.errorCount, run.declinedCount, run.leftoverCount], [3, 0, 2]);
    assert.match((await lastRun()).errorText, /could not use the saved payment methods/);
    const rows = await w.rows(`select status, needs_staff, retry_on, first_failed_on, attempt_count, notification_status from recurring_billing_items`);
    assert.equal(rows.length, 3);
    for (const row of rows) assert.deepEqual([row.status, row.needs_staff, row.retry_on, row.first_failed_on, row.attempt_count, row.notification_status], ['error', true, null, null, 0, null]);
    // The family's own page says nothing is past due, and no rescue link is made.
    assert.equal((await w.one(`select count(*)::int as n from billing_charge_ledger where status = 'failed'`)).n, 0);
    assert.equal((await w.one('select count(*)::int as n from declined_card_rescues')).n, 0);
    if (answer === 'gone') assert.match((await attention()).items[0].reasonText ?? JSON.stringify((await attention()).items[0]), /no record of this saved payment method/);
    // The rest are charged once the account is right, and the three are charged by hand.
    w.answers.clear();
    assert.equal((await w.at('2027-01-02').run()).chargedCount, 2);
    const stuck = (await attention()).items[0];
    assert.equal((await call('POST', `/v1/admin/billing/items/${stuck.id}/retry`, { confirm: true, expectedCents: stuck.chargeNow.totalCents })).status, 'charged');
  });
}

test('one record not found does not stop the others, and a family that owed before still owes', async () => {
  const kid = await w.kid();
  const good = await w.kid();
  w.answers.set(kid.profile, ['decline', 'gone']);
  await w.run();
  assert.equal(await w.ledger(good, '2027-01-01'), 'charged');
  await w.at('2027-01-04').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'failed');
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.needs_staff, item.attempt_count], ['error', true, 1]);
});

// ---------------------------------------------------------------------------
// The school's own login
// ---------------------------------------------------------------------------

test('a school without its own login, or with another school\'s, is not charged and cannot be turned on', async () => {
  const kid = await w.kid();
  const east = await w.kid({ location: 'eastmad' });
  const body = { dryRun: false, confirm: true, locationId: 'waunakee', expectedCount: 1, expectedCents: 10000 };
  for (const env of [
    { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '' }, { AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE: ' ' }, { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: ENV.AUTHORIZENET_API_LOGIN_ID__VERONA },
  ]) {
    const look = await call('GET', '/v1/admin/billing/preview?location=waunakee', {}, env as any);
    assert.deepEqual([look.totals.readyCount, look.lines[0].blockedBy], [0, 'no_own_login']);
    await refuses(call('POST', '/v1/admin/billing/run', body, env as any), 'no_own_login', /own Authorize\.net login/);
    await refuses(call('POST', `/v1/admin/billing/schedules/${kid.schedule}/decide`, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }, env as any), 'no_own_login');
    assert.equal(w.charges.length, 0);
  }
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false where location_id = 'waunakee'`);
  const env = { AUTHORIZENET_API_LOGIN_ID__WAUNAKEE: '' };
  const first = await call('GET', '/v1/admin/billing/first-run?location=waunakee&startOn=2027-01-01', {}, env);
  assert.deepEqual([first.schools[0].problem, first.chargeCount], ['no_own_login', 0]);
  await refuses(call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 0, expectedCents: 0 }, env), 'no_own_login', /Nothing was changed/);
  // Turning it off never needs a login.
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 1, expectedCents: 10000 });
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: false }] }, env);
  await call('PATCH', '/v1/admin/billing/config', { schools: [{ locationId: 'waunakee', on: true }], confirm: true, expectedCount: 1, expectedCents: 10000 });

  // The main switch looks at every school that is on.
  await w.pool.query('update recurring_billing_config set enabled = false');
  await refuses(call('PATCH', '/v1/admin/billing/config', { enabled: true, confirm: true, expectedCount: 1, expectedCents: 10000 }, env), 'no_own_login');
  await w.pool.query('update recurring_billing_config set enabled = true');

  const run = await w.run({}, {}, env);
  assert.deepEqual([await w.ledger(kid, '2027-01-01'), await w.ledger(east, '2027-01-01')], [undefined, 'charged']);
  assert.equal(run.lines.find(line => line.scheduleId === kid.schedule)!.reason, 'no_own_login');
  assert.match((await lastRun()).errorText, /own Authorize\.net login/);
  await w.at('2027-01-02').run();
  assert.equal(await w.ledger(kid, '2027-01-01'), 'charged');
});

// ---------------------------------------------------------------------------
// No clear default
// ---------------------------------------------------------------------------

test('several usable methods and no single default: nothing is charged until staff choose', async () => {
  const kid = await w.kid();
  await w.card(kid.family, 'waunakee', '83000001');
  // The GymDesk import marked every method it loaded.
  await w.pool.query('update payment_profiles set is_default = true');
  const run = await w.run();
  assert.equal(w.charges.length, 0);
  assert.equal(run.lines[0].reason, 'no_default_method');
  const line = (await attention()).waiting[0];
  assert.match(line.reasonText, /more than one saved payment method and no single default\. Open the profile and choose the one to charge/);
  await refuses(decide(kid, { action: 'charge_now', confirm: true, expectedCents: 10000, dueOn: '2027-01-01' }), 'no_default_method');
  // None marked is the same question.
  await w.pool.query('update payment_profiles set is_default = false');
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 0);
  // Listed for as long as it takes.
  await w.through('2027-01-03', '2027-01-09');
  assert.match((await attention()).items[0].note, /no single default/);

  await w.pool.query(`update payment_profiles set is_default = true where payment_profile_id = '83000001'`);
  const item = (await attention()).items[0];
  assert.equal((await call('POST', `/v1/admin/billing/items/${item.id}/retry`, { confirm: true, expectedCents: item.chargeNow.totalCents })).status, 'charged');
  assert.deepEqual(w.charges.map(charge => charge.profile), ['83000001']);
});

test('an expired second card is not a choice, and a default chosen away during the run stops the charge', async () => {
  const kid = await w.kid();
  await w.card(kid.family, 'waunakee', '83000002', { expYear: 2020 });
  await w.pool.query('update payment_profiles set is_default = true');
  const other = await w.kid();
  await w.card(other.family, 'waunakee', '83000003');
  await w.pool.query(`update payment_profiles set is_default = payment_profile_id = $1 where family_id = $2`, [other.profile, other.family]);
  await w.run();
  assert.deepEqual(w.charges.map(charge => charge.profile).sort(), [kid.profile, other.profile].sort());
});

// ---------------------------------------------------------------------------
// Two right plans
// ---------------------------------------------------------------------------

test('two right plans are answered once, and both are charged on the right day for a year', async () => {
  const kid = await w.kid({ planName: 'MPK' });
  const extra = await w.kid({ family: kid.family, planName: 'Fitboxing', cents: 5000, card: false, dueOn: '2027-01-15' });
  await w.pool.query('update membership_members set member_id = $2 where membership_id = $1', [extra.membership, kid.member]);
  await w.run();
  assert.equal(w.charges.length, 0);
  await decide(kid, { action: 'both_right', dueOn: '2027-01-01' });
  await w.through('2027-01-01', '2027-12-31');
  const days = (cents: number) => w.charges.filter(charge => charge.cents === cents).map(charge => charge.at);
  assert.deepEqual(days(10000), Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}-01`));
  assert.deepEqual(days(5000), Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, '0')}-15`));
});
