import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { makeWorld, type World } from './billing-world.ts';
import { payerCard, paymentsOf, sharesOf, splitKid, type SplitKid } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_run_test'); });
after(async () => { await w.pool.end(); });

const brief = async (kid: SplitKid, dueOn = '2027-01-01') => (await sharesOf(w, kid, dueOn)).map(share => [share.status, share.mode, share.paid_cents, share.attempt_count, share.needs_staff]);
const ledger = (kid: SplitKid, dueOn = '2027-01-01') => w.one(`select status, amount_cents, needs_staff from billing_charge_ledger where membership_id = $1 and period_on = $2::date`, [kid.membership, dueOn]);
const chargesOf = (kid: SplitKid) => w.charges.filter(charge => [kid.pat.profile, kid.lee.profile].includes(charge.profile)).map(charge => [charge.profile === kid.pat.profile ? 'pat' : 'lee', charge.cents, charge.invoice[0]]);
/** Whatever happened, the two shares are the price, and nobody's card was charged for more than their own share. */
async function sane(kid: SplitKid, cents: number): Promise<void> {
  for (const bill of await w.rows(`select i.id, i.amount_cents from recurring_billing_items i where i.schedule_id = $1 and exists (select 1 from recurring_billing_shares x where x.item_id = i.id)`, [kid.schedule])) {
    const sum = await w.one(`select sum(amount_cents)::int as cents from recurring_billing_shares where item_id = $1`, [bill.id]);
    assert.equal(sum.cents, bill.amount_cents);
    assert.equal(bill.amount_cents, cents);
  }
  const paid = await w.rows(`select claim_key, count(*)::int as n from manual_payments where membership_id = $1 and entry_type = 'payment' group by 1`, [kid.membership]);
  assert.ok(paid.every(row => row.n === 1));
}

test('both cards are charged their own share, and the bill is one paid bill', async () => {
  await w.reset();
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const kid = await splitKid(w, { cents: 20901 });
  const result = await w.run();
  assert.deepEqual(chargesOf(kid), [['pat', 10451 + 313, 's'], ['lee', 10450 + 313, 't']]);
  assert.deepEqual(await brief(kid), [['paid', 'auto', 10451, 1, false], ['paid', 'auto', 10450, 1, false]]);
  const item = await w.item(kid, '2027-01-01');
  assert.deepEqual([item.status, item.live_claim, item.reason, item.amount_cents, item.settled_with.length], ['settled', false, 'split_paid', 20901, 2]);
  assert.equal(await w.ledger(kid, '2027-01-01'), 'settled');
  assert.equal(await w.nextBill(kid), '2027-02-01');
  const paid = await paymentsOf(w, kid);
  assert.deepEqual(paid.map(row => [row.amount_cents, row.fee_cents, row.payer_guardian_id, row.claim_key.slice(-2), row.kind]), [[10451, 313, kid.pat.id, ':1', 'tuition'], [10450, 313, kid.lee.id, ':2', 'tuition']]);
  assert.deepEqual([result.plannedCount, result.chargedCount, result.chargedCents, result.lines.length, result.partPaidCount], [1, 1, 20901 + 626, 1, undefined]);
  assert.deepEqual(result.lines[0].shares!.map(share => share.status), ['charged', 'charged']);
  await sane(kid, 20901);

  // The same day again, and the next month.
  await w.run();
  assert.equal(w.charges.length, 2);
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 4);
  assert.deepEqual(await brief(kid, '2027-02-01'), [['paid', 'auto', 10451, 1, false], ['paid', 'auto', 10450, 1, false]]);
});

test('one card is declined: only that share is tried again, and next month goes on', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline', 'decline', 'decline']);
  const result = await w.run();
  assert.equal(result.lines[0].status, 'declined');
  assert.deepEqual([result.chargedCents, result.declinedCount, result.partPaidCount], [10450, 1, 1]);
  assert.deepEqual(await brief(kid), [['paid', 'auto', 10450, 1, false], ['declined', 'auto', 0, 1, false]]);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'split');
  assert.deepEqual(await ledger(kid), { status: 'failed', amount_cents: 10450, needs_staff: false });
  assert.equal((await w.rows(`select 1 from declined_card_rescues`)).length, 0);
  const patBefore = (await sharesOf(w, kid, '2027-01-01'))[0];
  // Its schedule is not due again until February.
  await w.through('2027-01-02', '2027-01-08');
  assert.deepEqual(chargesOf(kid), [['pat', 10450, 's'], ['lee', 10450, 't'], ['lee', 10450, 't'], ['lee', 10450, 't']]);
  assert.deepEqual(w.charges.map(charge => charge.at), ['2027-01-01', '2027-01-01', '2027-01-04', '2027-01-08']);
  assert.deepEqual(new Set(w.charges.map(charge => charge.invoice)).size, 4);
  assert.deepEqual((await brief(kid))[1], ['declined', 'auto', 0, 3, true]);
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01'))[0], patBefore);
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 6);
  assert.deepEqual(await brief(kid, '2027-02-01'), [['paid', 'auto', 10450, 1, false], ['paid', 'auto', 10450, 1, false]]);
});

test('a new card of the same payer brings a declined share forward, and the other payer\'s does not', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await payerCard(w, kid.family, kid.pat, { isDefault: true, profile: '89000001' });
  await w.at('2027-01-02').run();
  assert.equal(w.charges.length, 2);
  await payerCard(w, kid.family, kid.lee, { isDefault: true, profile: '89000002' });
  await w.at('2027-01-03').run();
  assert.deepEqual(w.charges.slice(2).map(charge => [charge.profile, charge.cents]), [['89000002', 10450]]);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
});

test('no answer on one share waits for a person, and the other share is charged', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.pat.profile, ['drop']);
  await w.run();
  assert.deepEqual(await brief(kid), [['unconfirmed', 'auto', 0, 1, true], ['paid', 'auto', 10450, 1, false]]);
  assert.deepEqual(await ledger(kid), { status: 'pending', amount_cents: 10450, needs_staff: true });
  await w.through('2027-01-02', '2027-01-20');
  assert.equal(w.charges.length, 2);
});

test('a refused school login stops the second share too, and the next run takes it', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.pat.profile, ['login']);
  const result = await w.run();
  assert.deepEqual(result.lines[0].shares!.map(share => share.status), ['error', 'leftover']);
  assert.deepEqual(await brief(kid), [['error', 'auto', 0, 0, true], ['due', 'auto', 0, 0, false]]);
  await w.at('2027-01-02').run();
  assert.deepEqual(chargesOf(kid), [['pat', 10450, 's'], ['lee', 10450, 't']]);
  assert.deepEqual((await brief(kid))[1], ['paid', 'auto', 10450, 1, false]);
});

test('by hand: nothing is charged for that payer, whatever they add later', async () => {
  await w.reset();
  const one = await splitKid(w, { hand: [2] });
  const both = await splitKid(w, { hand: [1, 2] });
  const later = await splitKid(w, { notAgreed: [2] });
  const result = await w.run();
  assert.deepEqual(result.lines.map(line => line.status).sort(), ['charged', 'charged', 'opened']);
  assert.deepEqual(chargesOf(one), [['pat', 10450, 's']]);
  assert.deepEqual(chargesOf(both), []);
  assert.deepEqual(await brief(both), [['due', 'hand', 0, 0, false], ['due', 'hand', 0, 0, false]]);
  assert.deepEqual((await brief(later))[1], ['due', 'hand', 0, 0, true]);
  await w.pool.query(`insert into split_agreements (split_id, slot, guardian_id, terms, wording_version, wording, how, recorded_by, agreed_on, first_charge_on)
    select split_id, 2, $2, terms, 'test', 'I agree.', 'portal', 'test', '2027-01-02', '2027-01-01' from split_agreements where split_id = $1`, [later.split, later.lee.id]);
  await w.through('2027-01-02', '2027-01-05');
  assert.deepEqual(chargesOf(later), [['pat', 10450, 's']]);
  // Lee is ready now, so the next bill is charged.
  await w.at('2027-02-01').run();
  assert.deepEqual(chargesOf(later).slice(1), [['pat', 10450, 's'], ['lee', 10450, 't']]);
});

test('an agreed payer with no working card is charged once they add one, within the days allowed', async () => {
  await w.reset();
  const kid = await splitKid(w, { noCard: [2] });
  const late = await splitKid(w, { noCard: [2] });
  await w.run();
  assert.deepEqual((await brief(kid))[1], ['due', 'auto', 0, 0, true]);
  await payerCard(w, kid.family, kid.lee);
  await w.at('2027-01-03').run();
  assert.deepEqual(chargesOf(kid), [['pat', 10450, 's'], ['lee', 10450, 't']]);
  await payerCard(w, late.family, late.lee);
  await w.at('2027-01-20').run();
  assert.deepEqual(chargesOf(late), [['pat', 10450, 's']]);
});

test('100 and 0: one share, and the bill is paid when it is', async () => {
  await w.reset();
  const kid = await splitKid(w, { percent: 0 });
  await w.run();
  assert.deepEqual(chargesOf(kid), [['lee', 20900, 't']]);
  assert.equal((await sharesOf(w, kid, '2027-01-01')).length, 1);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
});

test('two runs at once charge each share once', async () => {
  await w.reset();
  const kids = [await splitKid(w), await splitKid(w)];
  await Promise.all([w.run(), w.run(), w.run()]);
  for (const kid of kids) {
    assert.equal(chargesOf(kid).length, 2);
    await sane(kid, 20900);
  }
});

test('turning billing off between the two shares leaves the second one for later', async () => {
  await w.reset();
  const kid = await splitKid(w);
  const { attemptCharge } = w.deps() as any;
  await w.run({}, { attemptCharge: async (env: unknown, body: unknown) => {
    const answer = await attemptCharge(env, body);
    await w.pool.query(`update recurring_billing_config set enabled = false`);
    return answer;
  } } as any);
  assert.deepEqual(await brief(kid), [['paid', 'auto', 10450, 1, false], ['due', 'auto', 0, 0, false]]);
  await w.pool.query(`update recurring_billing_config set enabled = true`);
  await w.run();
  assert.deepEqual(chargesOf(kid), [['pat', 10450, 's'], ['lee', 10450, 't']]);
});

/** Stop the run dead when a query matches, as if the Worker had been killed there. */
function killAt(match: (sql: string, params: unknown[]) => boolean) {
  let dead = false;
  const query = (real: (sql: string, params?: unknown[]) => Promise<unknown>) => async (sql: string, params: unknown[] = []) => {
    if (dead && sql !== 'rollback') throw new Error('worker gone');
    if (match(sql, params)) { dead = true; throw new Error('worker gone'); }
    return real(sql, params);
  };
  return {
    query: query((sql, params) => w.pool.query(sql, params)),
    connect: async () => {
      const client = await w.pool.connect();
      return { query: query((sql, params) => client.query(sql, params)), release: () => client.release() };
    },
  };
}

async function runKilled(match: (sql: string, params: unknown[]) => boolean): Promise<void> {
  const real = { query: w.pool.query, connect: w.pool.connect };
  const killed = killAt(match);
  const { runDailyRecurringBilling } = await import('../src/daily-recurring-billing.ts');
  const { ENV } = await import('./billing-world.ts');
  await runDailyRecurringBilling(killed as any, ENV as any, { triggeredBy: 'cron' }, w.deps()).catch(() => {});
  assert.equal(w.pool.query, real.query);
}

test('a run that dies anywhere never charges a share twice, and the next runs finish the rest', async () => {
  const ages = () => w.pool.query(`update recurring_billing_shares set attempted_at = attempted_at - interval '1 hour'`);
  const cases: Array<[string, (sql: string, params: unknown[]) => boolean, { charged: number; then: Array<[string, string]>; total: number }]> = [
    ['before the bill is opened', sql => /insert into recurring_billing_items/.test(sql), { charged: 0, then: [['paid', 'paid']], total: 2 }],
    ['while the bill is opened', sql => /insert into recurring_billing_shares/.test(sql), { charged: 0, then: [['paid', 'paid']], total: 2 }],
    ['after it is opened, before a share is taken', sql => /update recurring_billing_shares\s+set status = 'planned'/.test(sql), { charged: 0, then: [['paid', 'paid']], total: 2 }],
    ['after the first card, before the payment is saved', sql => /insert into manual_payments/.test(sql), { charged: 1, then: [['unconfirmed', 'paid']], total: 2 }],
    ['after the payment is saved, before the share is', sql => /update recurring_billing_shares set status = case when \$3 = amount_cents/.test(sql), { charged: 1, then: [['paid', 'paid']], total: 2 }],
  ];
  for (const [name, match, want] of cases) {
    await w.reset();
    const kid = await splitKid(w);
    await runKilled(match);
    assert.equal(w.charges.length, want.charged, name);
    await ages();
    // The fake clock is noon, and a claim is old after 20 minutes.
    await w.run({}, { now: new Date('2027-01-01T18:00:00Z') });
    await w.at('2027-01-02').run();
    await w.run();
    assert.deepEqual([(await sharesOf(w, kid, '2027-01-01')).map(share => share.status)], want.then, name);
    assert.equal(w.charges.length, want.total, name);
    const item = await w.item(kid, '2027-01-01');
    assert.equal(item.status, want.then[0].includes('unconfirmed') ? 'split' : 'settled', name);
    await sane(kid, 20900);
  }
});

test('both shares paid and the bill not closed: the next run closes it', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  await w.pool.query(`update recurring_billing_items set status = 'split', live_claim = true, reason = null`);
  await w.at('2027-01-02').run();
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  assert.equal(w.charges.length, 2);
});

test('shares keep the terms their bill was opened with', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await w.pool.query(`update payment_splits set ends_on = '2027-02-01', after_end = null, ended_by = 'test', ended_at = now()`);
  await w.at('2027-01-04').run();
  assert.equal(chargesOf(kid).length, 3);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  // Nobody has said who pays February.
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 3);
  assert.equal(await w.nextBill(kid), '2027-02-01');
});

test('cancelling or a hold stops an open share, and leaves it for a person', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [kid.membership]);
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, 2);
  assert.deepEqual((await brief(kid))[1], ['declined', 'auto', 0, 1, true]);
  assert.equal((await w.item(kid, '2027-01-01')).needs_staff, false);
});

test('a tuition payment nobody put on a share stops that share from being charged as well', async () => {
  await w.reset();
  const kid = await splitKid(w);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  await w.deskPaid(kid.family, '2027-01-03', 10450);
  await w.at('2027-01-04').run();
  assert.equal(w.charges.length, 2);
  assert.deepEqual((await brief(kid))[1], ['declined', 'auto', 0, 1, true]);
});

test('the database refuses a whole-bill claim for a split, from any Worker', async () => {
  await w.reset();
  const kid = await splitKid(w, { startOn: '2027-02-01' });
  const run = (await w.one(`insert into recurring_billing_runs (run_date, mode, triggered_by) values ('2027-01-01', 'live', 'cron') returning id`)).id;
  const claim = (dueOn: string) => w.pool.query(
    `insert into recurring_billing_items (run_id, schedule_id, bill_date, location_id, membership_id, amount_cents, total_cents, status, live_claim, attempt_count)
     values ($1, $2, $3::date, 'waunakee', $4, 20900, 20900, 'planned', true, 1) on conflict (schedule_id, bill_date) do update set status = 'planned', live_claim = true`,
    [run, kid.schedule, dueOn, kid.membership]);
  await claim('2027-01-01');
  await assert.rejects(claim('2027-02-01'), { code: '23505' });
  await w.pool.query(`update payment_splits set ends_on = '2027-03-01'`);
  await assert.rejects(claim('2027-03-01'), { code: '23505' });
  await w.pool.query(`update payment_splits set after_end = 'one_family_bill'`);
  await claim('2027-03-01');
  await assert.rejects(claim('2027-02-01'), { code: '23505' });
});

test('an open split bill cannot be closed as a whole', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [1, 2] });
  await w.run();
  const item = await w.item(kid, '2027-01-01');
  await assert.rejects(w.pool.query(`update recurring_billing_items set status = 'settled' where id = $1`, [item.id]), { code: '23505' });
  const { saveItem } = await import('../src/daily-recurring-billing.ts');
  await assert.rejects(saveItem(w.pool as any, { runId: item.run_id }, { scheduleId: kid.schedule, dueOn: '2027-01-01', locationId: 'waunakee', membershipId: kid.membership, tuitionCents: 20900, creditCents: 0, settledWith: [] } as any, { status: 'waived', needsStaff: false }), /already_handled/);
  const { returnCredits } = await import('../src/tuition-credits.ts');
  await assert.rejects(returnCredits(w.pool as any, { scheduleId: kid.schedule, dueOn: '2027-01-01', locationId: 'waunakee' }, { by: 'x', note: '' }), /shares of this bill/);
});
