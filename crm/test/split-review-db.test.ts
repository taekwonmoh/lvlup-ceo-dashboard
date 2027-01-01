/** What two payers of one family must never be charged, shown, or told. Each test is a way it once went wrong. Invented families, no network. */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { planBillingRun } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { addDays } from '../src/hold-proration.ts';
import { loadPaidPayment, saveOutsideMoneyBack } from '../src/money-back.ts';
import { withTx } from '../src/query.ts';
import { handleBillingActions } from '../src/billing-actions.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';
import { desk, env, splitCalls } from './split-calls.ts';
import { addGuardian, agreeWhole, payerCard, sharesOf, splitKid, type Payer, type SplitKid } from './split-world.ts';
import { withChicagoDay } from './freeze-day.ts';

let w: World;
let on: ReturnType<typeof splitCalls>;
before(async () => { w = await makeWorld('crm_split_review_test'); on = splitCalls(w); });
after(async () => { await w.pool.end(); });

const login = (payer: { email: string }, kid: Kid) => w.login({ role: 'guardian', email: payer.email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined } as any);
const get = async (payer: { email: string }, kid: Kid, path: string) => (await w.call(login(payer, kid), 'GET', path, undefined, env)).body;
const planOf = async (day: string) => (await planBillingRun(w.pool as never, { on: day, locationIds: ['waunakee'] })).lines;
const items = () => w.rows(`select amount_cents, status, reason from recurring_billing_items order by bill_date, amount_cents desc`);
const cardOf = async (payer: Payer) => (await w.one(`select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1`, [payer.id])).id as string;
/** Money at the desk for everything both schedules cost, before January is billed. */
const markBilled = () => w.pool.query(`update imported_billing_schedules set crm_billed_through_on = '2026-12-01'`);
const NONCE = { agree: true, methodType: 'card', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value-1234567890' } };

// ---------------------------------------------------------------------------
// Money at the desk.
// ---------------------------------------------------------------------------

test('one check at the desk for a share and a sibling is never followed by a card charge, the same as with no split', async () => {
  const pay = (kid: Kid, extra: Record<string, unknown>) => w.call(w.login(), 'POST', '/v1/pos/manual-payment', {
    memberId: kid.member, method: 'cash', lineItems: [{ category: 'tuition', description: 'Tuition', amount: '204.50', amountCents: 20450, unitPriceCents: 20450, priceCents: 20450, qty: 1, quantity: 1 }], ...extra,
  }, { MANUAL_PAYMENTS_ENABLED: '1' });
  await w.reset();
  const alone = await w.kid({ cents: 10450 });
  await w.kid({ family: alone.family, cents: 10000, card: false });
  await markBilled();
  assert.equal((await pay(alone, {})).status, 201);
  await w.pool.query(`update manual_payments set paid_on = '2027-01-01'`);
  const plan = async (kid: Kid) => (await planOf('2027-01-01')).filter(line => line.familyId === kid.family).map(line => [line.tuitionCents, line.action, line.reason]).sort((a, b) => Number(b[0]) - Number(a[0]));
  const control = await plan(alone);
  assert.deepEqual(control, [[10450, 'settle', 'crm_payment'], [10000, 'decide', 'paid_ahead']]);
  await w.run();
  assert.deepEqual(on.charged(), []);

  await w.reset();
  const kid = await splitKid(w, { otherBills: 1 });
  const ben = await w.kid({ family: kid.family, cents: 10000, card: false, name: 'Ben' });
  await agreeWhole(w, kid, kid.pat, ben);
  await markBilled();
  assert.equal((await pay(kid, { payerGuardianId: kid.pat.id })).status, 201);
  await w.pool.query(`update manual_payments set paid_on = '2027-01-01'`);
  const lines = (await planOf('2027-01-01')).filter(line => line.familyId === kid.family);
  assert.deepEqual(lines.map(line => [line.tuitionCents, line.action, line.reason]).sort((a, b) => Number(b[0]) - Number(a[0])), [[20900, 'split', null], control[1]]);
  await w.run();
  assert.deepEqual(on.charged(), [[kid.lee.profile, 10450]], 'only the other payer’s own share');
  const [pat] = await sharesOf(w, kid, '2027-01-01');
  assert.deepEqual([pat.status, pat.paid_cents], ['paid', 10450]);
});

test('a family payment that is the exact price of the sibling’s bill pays that bill, not a share', async () => {
  for (const [cash, siblingCents, patShare] of [[15000, 15000, 'charged'], [25450, 15000, 'paid'], [20450, 10000, 'paid']] as const) {
    await w.reset();
    const kid = await splitKid(w, { otherBills: 1 });
    const ben = await w.kid({ family: kid.family, cents: siblingCents, card: false, name: 'Ben' });
    await agreeWhole(w, kid, kid.pat, ben);
    await markBilled();
    await w.deskPaid(kid.family, '2027-01-01', cash, { payerGuardianId: kid.pat.id });
    await w.run();
    assert.deepEqual((await items()).find((row: any) => row.amount_cents === siblingCents), { amount_cents: siblingCents, status: 'settled', reason: 'crm_payment' }, String(cash));
    assert.deepEqual(on.charged(), patShare === 'charged' ? [[kid.pat.profile, 10450], [kid.lee.profile, 10450]] : [[kid.lee.profile, 10450]], String(cash));
  }
});

test('one payer’s money never closes the other payer’s share', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  const max = await w.kid({ family: kid.family, cents: 20900, card: false, name: 'Max' });
  await w.pool.query(`insert into payment_splits (family_id, member_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, $2, 'waunakee', 'percent', 50, '2027-01-01', 'test')`, [kid.family, max.member]);
  await w.pool.query(`insert into payment_split_payers (split_id, slot, guardian_id, pays_by_hand) select s.id, p.slot, p.guardian_id, p.pays_by_hand from payment_splits s, payment_split_payers p where s.member_id = $1 and p.split_id = $2`, [max.member, kid.split]);
  await markBilled();
  // Less than the whole bill. For all of it staff are asked first: see the next test.
  await w.deskPaid(kid.family, '2027-01-01', 17000, { memberId: kid.member, payerGuardianId: kid.lee.id });
  await w.run();
  const [first, second] = [await sharesOf(w, kid, '2027-01-01'), await sharesOf(w, max, '2027-01-01')];
  assert.deepEqual(first.map((row: any) => [row.status, row.paid_cents]), [['paid', 10450], ['paid', 10450]]);
  assert.deepEqual(on.charged(), [[kid.pat.profile, 10450]], 'Pat pays for the first student, by card, and has not agreed for the second');
  assert.equal(second[1].paid_cents, 0, 'what is left of Lee’s money waits for a person');
  assert.equal((await on.staff('GET', 'splits/unpaid?location=waunakee')).shares.find((share: any) => share.id === second[1].id).waiting?.payments[0].cents, 6550);

  // Two months of one half: February still asks Pat for Pat's half.
  await w.reset();
  const ahead = await splitKid(w, { hand: [2], dueOn: '2027-01-05' });
  await w.deskPaid(ahead.family, '2027-01-30', 20900, { memberId: ahead.member, payerGuardianId: ahead.lee.id });
  await w.at('2027-02-05').run();
  assert.ok((await sharesOf(w, ahead, '2027-02-05')).every((row: any) => row.guardian_id !== ahead.pat.id || row.status !== 'paid' || row.gateway_transaction_id));
  assert.ok((await w.rows(`select 1 from recurring_billing_items where status = 'settled' and reason = 'crm_payment'`)).length === 0);
});

/** Pat and Lee, half each, both by card. January is paid by both, the way it always is. */
async function januaryPaid(): Promise<SplitKid> {
  await w.reset();
  const kid = await splitKid(w, {});
  await w.run();
  assert.deepEqual(on.charged(), [[kid.pat.profile, 10450], [kid.lee.profile, 10450]]);
  w.charges.length = 0;
  return kid;
}
const unpaid = async (id: string) => (await on.staff('GET', 'splits/unpaid?location=waunakee')).shares.find((share: any) => share.id === id);

test('one parent pays the whole month in cash: the other card waits until staff say what it was for', async () => {
  for (const paidOn of ['2027-01-28', '2027-02-01']) {
    // "It paid the whole bill."
    const kid = await januaryPaid();
    const cash = await w.deskPaid(kid.family, paidOn, 20900, { memberId: kid.member, payerGuardianId: kid.pat.id });
    await w.at('2027-02-01').run();
    assert.deepEqual(on.charged(), [], `${paidOn}: nobody is charged for a month that may be paid`);
    const [pat, lee] = await sharesOf(w, kid, '2027-02-01');
    assert.deepEqual([pat.status, pat.paid_cents, lee.status, lee.reason, lee.needs_staff], ['paid', 10450, 'due', 'other_payer_paid_whole', true]);
    const share = await unpaid(lee.id);
    assert.deepEqual([share.chargeNow, share.waiting.payments[0].otherPayer, share.waiting.ifNot.totalCents], [null, true, 10450]);
    assert.match(share.waiting.payments[0].text, /^Pat Sample paid \$209\.00 card on (Jan 28|Feb 1)\. \$104\.50 of it is not used yet\. Did it pay the whole bill, or only Pat Sample's own share/);
    await assert.rejects(on.staff('POST', `shares/${lee.id}/charge`, { expectedCents: 10450 }), { code: 'payment_waiting' });
    // Lee reads that there is nothing to do now, and not that Pat paid.
    const page = JSON.stringify(await on.portal(kid.lee, kid));
    assert.match(page, /The school is checking this bill\./);
    assert.doesNotMatch(page, /\bPat\b|a payment you made/);
    await on.staff('POST', 'splits/place-payment', { paymentRef: cash.paymentRef, shareId: lee.id });
    assert.deepEqual((await sharesOf(w, kid, '2027-02-01')).map((row: any) => row.status), ['paid', 'paid']);
    assert.equal((await w.item(kid, '2027-02-01')).status, 'settled');
    assert.equal((await w.one(`select payer_guardian_id::text as id from manual_payments where payment_ref = $1`, [cash.paymentRef])).id, kid.pat.id, 'it stays Pat’s payment');
    // It is used up, so March is a normal month.
    await w.at('2027-03-01').run();
    assert.deepEqual(on.charged(), [[kid.pat.profile, 10450], [kid.lee.profile, 10450]]);
  }

  // "Only Pat's own share": then Lee is charged, Pat's March waits, and nobody asks about Lee again.
  const kid = await januaryPaid();
  const cash = await w.deskPaid(kid.family, '2027-02-01', 41800, { memberId: kid.member, payerGuardianId: kid.pat.id });
  await w.at('2027-02-01').run();
  const lee = (await sharesOf(w, kid, '2027-02-01'))[1];
  await on.staff('POST', `shares/${lee.id}/charge`, { expectedCents: 10450, notFor: [cash.paymentRef] });
  assert.deepEqual(on.charged(), [[kid.lee.profile, 10450]]);
  await w.at('2027-03-01').run();
  assert.deepEqual(on.charged(), [[kid.lee.profile, 10450], [kid.lee.profile, 10450]]);
  assert.deepEqual((await sharesOf(w, kid, '2027-03-01')).map((row: any) => [row.status, row.reason]), [['due', 'paid_ahead'], ['paid', null]]);

  // A share that is open already, because the card was declined, is held the same way.
  await w.reset();
  const again = await splitKid(w, {});
  w.answers.set(again.lee.profile, ['decline']);
  await w.run();
  await w.deskPaid(again.family, '2027-01-02', 20900, { memberId: again.member, payerGuardianId: again.pat.id });
  await w.at('2027-01-08').run();
  assert.equal(on.charged().length, 2, 'only the two tries of the first day');
  assert.equal((await unpaid((await sharesOf(w, again, '2027-01-01'))[1].id)).waiting.payments[0].otherPayer, true);
});

test('the payment form asks what it is for when one parent pays more than their share', async () => {
  // January was charged on the card on the 1st. Cash the same day for the same share looks
  // like that charge, which is the duplicate warning doing its job. This test is about the
  // split question, so the desk day is the 2nd, after the card charge.
  await withChicagoDay('2027-01-02', async () => {
    const pay = (kid: Kid, amountCents: number, more: Record<string, unknown> = {}) => w.call(w.login(), 'POST', '/v1/pos/manual-payment', {
      memberId: kid.member, method: 'cash', paidOn: '2027-01-02', lineItems: [{ category: 'tuition', description: 'Tuition', amountCents }], ...more,
    }, { MANUAL_PAYMENTS_ENABLED: '1' }).catch((err: any) => ({ status: err.status, body: { error: { code: err.code, details: err.details } } as any }));
    const kid = await januaryPaid();
    const asked = await pay(kid, 20900, { payerGuardianId: kid.pat.id });
    assert.deepEqual([asked.status, asked.body.error.code, asked.body.error.details.shareCents, asked.body.error.details.billCents], [409, 'whole_or_share', 10450, 20900]);
    assert.equal((await w.rows(`select 1 from manual_payments where source = 'manual'`)).length, 0);
    assert.equal((await pay(kid, 10450, { payerGuardianId: kid.pat.id })).status, 201, 'their own share is not asked about');
    assert.equal((await pay(kid, 20900, { payerGuardianId: 'unknown' })).status, 201);

    // The whole bill, for both: February is closed and nobody is charged. March is normal.
    for (const splitCovers of ['both', 'own'] as const) {
      const one = await januaryPaid();
      assert.equal((await pay(one, 20900, { payerGuardianId: one.pat.id, splitCovers })).status, 201);
      await w.pool.query(`update manual_payments set paid_on = '2027-02-01' where split_covers is not null`);
      await w.at('2027-02-01').run();
      const march = [[one.pat.profile, 10450], [one.lee.profile, 10450]];
      assert.deepEqual(on.charged(), splitCovers === 'both' ? [] : [march[1]], splitCovers);
      assert.equal((await w.item(one, '2027-02-01')).status, 'settled');
      await w.at('2027-03-01').run();
      assert.deepEqual(on.charged(), splitCovers === 'both' ? march : [march[1], march[1]], 'the rest of Pat’s own money holds only Pat’s card');
    }

    // A family with one payer is never asked.
    const whole = await w.kid({ cents: 10000 });
    assert.equal((await pay(whole, 20900)).status, 201);
  });
});

/** January: Pat's half went through on the card, and Lee's was declined twice. */
async function leeDeclined(cadence?: 'every_2_weeks'): Promise<SplitKid> {
  await w.reset();
  const kid = await splitKid(w, cadence ? { cadence } as any : {});
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map((row: any) => row.status), ['paid', 'declined']);
  w.answers.delete(kid.lee.profile);
  w.charges.length = 0;
  return kid;
}

test('one parent brings the other parent’s declined half in cash: the form asks before it is saved', async () => {
  // The card charge is January 1. Cash on that same day for the same $104.50 is warned as a
  // duplicate of the card, so the desk day here is January 2, the day this cash is for.
  await withChicagoDay('2027-01-02', async () => {
    const pay = (kid: Kid, more: Record<string, unknown> = {}) => w.call(w.login(), 'POST', '/v1/pos/manual-payment', {
      memberId: kid.member, method: 'cash', paidOn: '2027-01-02', lineItems: [{ category: 'tuition', description: 'Tuition', amountCents: 10450 }], ...more,
    }, { MANUAL_PAYMENTS_ENABLED: '1' }).catch((err: any) => ({ status: err.status, body: { error: { code: err.code, message: err.message, details: err.details } } as any }));
    const asked = async (kid: SplitKid, payer: Payer) => (await pay(kid, { payerGuardianId: payer.id }));
    const day = () => w.pool.query(`update manual_payments set paid_on = '2027-01-02' where method = 'cash'`);

    let kid = await leeDeclined();
    const question = await asked(kid, kid.pat);
    assert.deepEqual([question.status, question.body.error.code, question.body.error.details], [409, 'whole_or_share', { otherShare: { dueOn: '2027-01-01', leftCents: 10450 } }]);
    assert.match(question.body.error.message, /Is this for the other parent’s share\?/);
    assert.equal((await w.rows(`select 1 from manual_payments where method = 'cash'`)).length, 0, 'nothing is saved before the answer');
    assert.equal((await asked(kid, kid.lee)).status, 201, 'Lee brings Lee’s own share, so nobody asks');

    // Yes: it goes on Lee's share, Lee's card is left alone, and February is a normal month.
    kid = await leeDeclined();
    const yes = await pay(kid, { payerGuardianId: kid.pat.id, splitCovers: 'both' });
    assert.equal(yes.status, 201, JSON.stringify(yes.body));
    assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map((row: any) => [row.status, row.paid_cents]), [['paid', 10450], ['paid', 10450]]);
    assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
    assert.equal((await w.one(`select payer_guardian_id::text as id from manual_payments where method = 'cash'`)).id, kid.pat.id, 'it stays Pat’s payment');
    await day();
    for (const on of ['2027-01-04', '2027-01-08']) await w.at(on).run();
    assert.deepEqual(on.charged(), []);
    await w.at('2027-02-01').run();
    assert.deepEqual(on.charged(), [[kid.pat.profile, 10450], [kid.lee.profile, 10450]]);

    // No: Lee still pays Lee's own, and Pat's cash is Pat's February.
    kid = await leeDeclined();
    assert.equal((await pay(kid, { payerGuardianId: kid.pat.id, splitCovers: 'own' })).status, 201);
    await day();
    await w.at('2027-01-04').run();
    assert.deepEqual(on.charged(), [[kid.lee.profile, 10450]]);
  });
});

test('the other parent’s declined half brought where nobody is asked: that card waits every morning until staff answer', async () => {
  for (const cadence of [undefined, 'every_2_weeks'] as const) {
    const kid = await leeDeclined(cadence);
    const cash = await w.deskPaid(kid.family, '2027-01-02', 10450, { memberId: kid.member, payerGuardianId: kid.pat.id });
    for (const on of ['2027-01-04', '2027-01-08']) await w.at(on).run();
    assert.deepEqual(on.charged(), [], cadence);
    const lee = (await sharesOf(w, kid, '2027-01-01'))[1];
    const share = await unpaid(lee.id);
    assert.deepEqual([share.chargeNow, share.waiting.payments.length, share.waiting.payments[0].otherPayer], [null, 1, true]);
    assert.match(share.waiting.payments[0].text, /^Pat Sample paid \$104\.50 .* None of it is used yet\. Is it for this share, or only for Pat Sample's own shares, this month and later\?$/);
    await assert.rejects(on.staff('POST', `shares/${lee.id}/charge`, { expectedCents: 10450 }), { code: 'payment_waiting' });
    await on.staff('POST', 'splits/place-payment', { paymentRef: cash.paymentRef, shareId: lee.id });
    assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map((row: any) => row.status), ['paid', 'paid']);
  }

  // Nobody answered before February: no card is charged for Lee's January.
  const kid = await leeDeclined();
  await w.deskPaid(kid.family, '2027-01-02', 10450, { memberId: kid.member, payerGuardianId: kid.pat.id });
  for (const on of ['2027-01-04', '2027-01-08', '2027-02-01', '2027-02-02']) await w.at(on).run();
  assert.equal((await sharesOf(w, kid, '2027-01-01'))[1].status, 'declined');
  assert.equal(on.charged().filter(([profile]) => profile === kid.lee.profile).length, 1, 'only Lee’s own February');
});

test('a share a person already paid for is not offered to be charged until staff answer', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  w.answers.set(kid.pat.profile, ['decline']);
  await w.run();
  w.at('2027-01-02');
  const paid = await w.deskPaid(kid.family, '2027-01-02', 10450, { memberId: kid.member, payerGuardianId: kid.pat.id });
  const pat = (await sharesOf(w, kid, '2027-01-01'))[0];
  const listed = async () => (await on.staff('GET', 'splits/unpaid?location=waunakee')).shares.find((share: any) => share.id === pat.id);
  const share = await listed();
  assert.deepEqual([share.chargeNow, share.canQueue], [null, false]);
  assert.match(share.waiting.payments[0].text, /^Pat Sample paid \$104\.50 .*on .*\. Is it for this bill\?$/);
  await assert.rejects(on.staff('POST', `shares/${pat.id}/charge`, { expectedCents: 10450 }), { code: 'payment_waiting' });
  assert.deepEqual(on.charged().length, 1, 'only the try that was declined');
  // "Yes": it goes on the share, and nothing is left to charge.
  await on.staff('POST', 'splits/place-payment', { paymentRef: paid.paymentRef, shareId: pat.id });
  assert.equal((await sharesOf(w, kid, '2027-01-01'))[0].status, 'paid');

  // "No": then, and only then, it can be charged.
  await w.reset();
  const other = await splitKid(w, { hand: [2] });
  w.answers.set(other.pat.profile, ['decline']);
  await w.run();
  w.at('2027-01-02');
  const cash = await w.deskPaid(other.family, '2027-01-02', 10450, { memberId: other.member, payerGuardianId: other.pat.id });
  const mine = (await sharesOf(w, other, '2027-01-01'))[0];
  await on.staff('POST', `shares/${mine.id}/charge`, { expectedCents: 10450, notFor: [cash.paymentRef] });
  assert.equal((await sharesOf(w, other, '2027-01-01'))[0].status, 'paid');
});

// ---------------------------------------------------------------------------
// Bills that are not split.
// ---------------------------------------------------------------------------

test('a sibling’s whole bill is charged only to the person who said yes to all of it, and everybody is told', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family({ name: 'Ana' });
  const ben = await w.kid({ family: kid.family, name: 'Ben', cents: 15000, card: false });
  const card = await on.familyCard(kid, '81110001', true);
  const { preview, split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: card, guardianId: lee.id }], otherBillsGuardianId: lee.id }));
  const [bill] = preview.otherBills;
  assert.deepEqual([bill.students, bill.dueOn, bill.priceCents, bill.payerName, bill.chargeOn], [['Ben'], '2027-01-01', 15000, 'Lee Sample', null]);
  assert.match(bill.text, /Ben's January 1, 2027 bill is not split\. The \$150\.00 will NOT be charged\. Lee Sample is set to pay it\./);
  const [first, second] = await on.emails(split.id);
  assert.match(second.text, /You also pay all of Ben's tuition, \$150\.00 each month\./);
  assert.doesNotMatch(first.text, /Ben|150/);
  await w.at('2027-01-01').run();
  assert.deepEqual(on.charged(), []);
  assert.ok(!(await w.rows(`select 1 from recurring_billing_items where schedule_id = $1 and status = 'charged'`, [ben.schedule])).length);

  // Lee says yes to both. Ben's bill and Lee's share go to Lee's card.
  await on.december();
  const again = await on.family({ name: 'Ana' });
  const max = await w.kid({ family: again.kid.family, name: 'Max', cents: 15000, card: false });
  const one = await on.familyCard(again.kid, '81110001', true);
  const saved = await on.save(on.halves(again.kid, again.pat, again.lee, { owners: [{ profileId: one, guardianId: again.lee.id }], otherBillsGuardianId: again.lee.id }));
  await on.agreed(again.kid, saved.split.id, 2);
  const page = await on.staff('GET', `splits?memberId=${again.kid.member}`);
  assert.equal(page.splits[0].payers[1].state, 'ready');
  assert.deepEqual(page.otherBills.bills.map((row: any) => [row.payerName, row.chargeOn, row.methodLabel]), [['Lee Sample', '2027-01-01', 'Visa ending 0001']]);
  assert.deepEqual((await on.portal(again.lee, again.kid)).shares.map((share: any) => [share.students, share.yourShareCents, share.whole ?? false]), [[['Ana'], 10450, false], [['Max'], 15000, true]]);
  assert.ok(!JSON.stringify(await on.portal(again.pat, again.kid)).includes('Max'));
  await w.at('2027-01-01').run();
  assert.deepEqual(on.charged().sort(), [['81110001', 10450], ['81110001', 15000]]);
  assert.equal((await w.one(`select payer_guardian_id::text as id from manual_payments where membership_id = $1`, [max.membership])).id, again.lee.id);
});

test('a card nobody has put a name on pays nothing in a family with a split, and staff see why', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family({ name: 'Ana' });
  await w.kid({ family: kid.family, name: 'Ben', cents: 15000, card: false });
  await on.familyCard(kid, '81110001', true);
  const { preview, split } = await on.save(on.halves(kid, pat, lee, { otherBillsGuardianId: pat.id }));
  assert.equal(preview.otherBills[0].chargeOn, null);
  await on.agreed(kid, split.id, 1);
  const page = await on.staff('GET', `splits?memberId=${kid.member}`);
  assert.match(page.otherBills.bills[0].text, /Nobody has said whose saved card this is/);
  const [line] = (await planOf('2027-01-01')).filter(row => row.tuitionCents === 15000);
  assert.deepEqual([line.action, line.reason], ['decide', 'card_owner_unknown']);
  await w.at('2027-01-01').run();
  assert.deepEqual(on.charged(), []);
});

test('after a split ends, a sibling stays with the parent who pays for them', async () => {
  for (const choice of ['hand', 'lee'] as const) {
    await on.december();
    const { kid, pat, lee } = await on.family({ name: 'Ana' });
    await w.kid({ family: kid.family, name: 'Ben', cents: 15000, card: false, dueOn: '2027-01-10' });
    const [mine, theirs] = [await on.familyCard(kid, '81110001'), await on.familyCard(kid, '82220002', true)];
    const { split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: mine, guardianId: pat.id }, { profileId: theirs, guardianId: lee.id }], otherBillsGuardianId: pat.id }));
    await on.agreed(kid, split.id, 1);
    await on.staff('POST', `splits/${split.id}/end`);
    const preview = await on.choose(split.id, choice === 'hand' ? { byHand: true } : { guardianId: lee.id, profileId: theirs, agreed: true, agreedOn: '2026-12-28' });
    assert.deepEqual(preview.otherBills.map((bill: any) => [bill.students[0], bill.payerName, bill.methodLabel, bill.dueOn]),
      [['Ana', ...(choice === 'hand' ? [null, null] : ['Lee Sample', 'Visa ending 0002']), '2027-01-01'], ['Ben', 'Pat Sample', 'Visa ending 0001', '2027-01-10']], choice);
    await w.at('2027-01-01').run();
    await w.at('2027-01-10').run();
    assert.deepEqual(on.charged(), choice === 'hand' ? [['81110001', 15000]] : [['82220002', 20900], ['81110001', 15000]], choice);
  }
});

test('when nobody was picked for the sibling, ending a split asks, and an answer can be given later', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family({ name: 'Ana' });
  await w.kid({ family: kid.family, name: 'Ben', cents: 15000, card: false, dueOn: '2027-01-10' });
  const [mine, theirs] = [await on.familyCard(kid, '81110001'), await on.familyCard(kid, '82220002', true)];
  const { split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: mine, guardianId: pat.id }, { profileId: theirs, guardianId: lee.id }] }));
  await on.staff('POST', `splits/${split.id}/end`);
  await on.choose(split.id, { byHand: true });
  await w.at('2027-01-10').run();
  assert.deepEqual(on.charged(), []);
  assert.match((await on.staff('GET', `splits?memberId=${kid.member}`)).otherBills.bills.at(-1).text, /nobody has said who pays this bill/);
  await on.staff('POST', `splits/${split.id}/other-bills`, { guardianId: pat.id });
  await w.at('2027-01-11').run();
  assert.deepEqual(on.charged(), [], 'picked is not the same as agreed');
  await on.agreed(kid, split.id, 1);
  await w.at('2027-01-12').run();
  assert.deepEqual(on.charged(), [['81110001', 15000]]);
});

test('a bill declined before the split never moves to the other parent’s card', async () => {
  await w.reset();
  const { kid, pat, lee } = await on.family();
  const [mine, theirs] = [await on.familyCard(kid, '81110001', true), await on.familyCard(kid, '82220002')];
  await w.pool.query(`update payment_profiles set is_default = (payment_profile_id = '81110001')`);
  w.answers.set('81110001', ['decline']);
  await w.run();
  w.at('2027-01-02');
  const { preview, split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: mine, guardianId: pat.id }, { profileId: theirs, guardianId: lee.id }], otherBillsGuardianId: lee.id }));
  assert.equal(preview.startOn, '2027-02-01');
  const open = preview.otherBills.find((bill: any) => bill.unpaid);
  assert.deepEqual([open.dueOn, open.payerName, open.methodLabel], ['2027-01-01', 'Pat Sample', 'Visa ending 0001']);
  assert.ok(open.chargeOn > '2027-01-02' && open.text.includes('is not paid yet'));
  await on.agreed(kid, split.id, 2);
  await w.through('2027-01-02', '2027-01-20');
  assert.deepEqual([...new Set(on.charged().map(([profile]) => profile))], ['81110001']);
});

// ---------------------------------------------------------------------------
// Moving a bill to another day.
// ---------------------------------------------------------------------------

const real = chicagoToday();
const day = (days: number) => addDays(real, days);
async function holdWorld() {
  await w.reset();
  await w.startOn('waunakee', day(-10));
  w.at(real);
  await w.pool.query(`insert into school_settings (location_id, section, saved) values ('waunakee', 'memberships', $1::jsonb) on conflict (location_id, section) do update set saved = excluded.saved`,
    [JSON.stringify({ familyHolds: true, familyEmail: 'school@example.test' })]);
}

test('taking back a hold brings the split with the bill, so it is not charged whole to one card', async () => {
  await holdWorld();
  const { kid, pat, lee } = await on.family({ dueOn: day(30) });
  await on.familyCard(kid, '81110001', true);
  const placed = await w.call(login(pat, kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' });
  const { preview } = await on.save(on.halves(kid, pat, lee));
  assert.ok(preview.startOn > day(30));
  assert.equal((await w.call(login(lee, kid), 'POST', `/v1/me/holds/${placed.body.hold.id}/withdraw`, {})).status, 200);
  assert.equal(await w.nextBill(kid), day(30));
  await w.at(day(30)).run();
  assert.deepEqual(on.charged(), []);
  assert.equal((await sharesOf(w, kid, day(30))).length, 2);
});

test('a hold taken back after a split ended does not split the bill again', async () => {
  await holdWorld();
  const { kid, pat, lee } = await on.family({ dueOn: day(30) });
  const [mine, theirs] = [await on.familyCard(kid, '81110001', true), await on.familyCard(kid, '82220002')];
  const { split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: mine, guardianId: pat.id }, { profileId: theirs, guardianId: lee.id }] }));
  for (const slot of [1, 2] as const) await on.agreed(kid, split.id, slot);
  const placed = await w.call(login(pat, kid), 'POST', '/v1/me/holds', { memberId: kid.member, startOn: day(20), length: 'month' });
  await on.staff('POST', `splits/${split.id}/end`);
  await on.choose(split.id, { guardianId: lee.id, profileId: theirs, agreed: true, agreedOn: real });
  await w.call(login(lee, kid), 'POST', `/v1/me/holds/${placed.body.hold.id}/withdraw`, {});
  assert.equal(await w.nextBill(kid), day(30));
  await w.at(day(30)).run();
  assert.deepEqual(on.charged(), [['82220002', 20900]]);
});

test('staff moving the bill earlier keeps it on the terms it had, at both ends', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  const [mine, theirs] = [await on.familyCard(kid, '81110001', true), await on.familyCard(kid, '82220002')];
  const { split } = await on.save(on.halves(kid, pat, lee, { owners: [{ profileId: mine, guardianId: pat.id }, { profileId: theirs, guardianId: lee.id }] }));
  // The desk's own route, on the day of this test's calendar: a bill is never moved to a day that is over, and these days are fixed.
  const decide = (schedule: string, to: string) => handleBillingActions({
    method: 'POST', parts: ['v1', 'admin', 'billing', 'schedules', schedule, 'decide'], search: new URLSearchParams(), body: { action: 'move_to', on: to },
    actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, platformRole: 'owner', exp: 9e9 } as any,
    pool: w.pool as any, env: ENV as any, deps: w.deps(),
  });
  const move = async (to: string) => assert.equal((await decide(kid.schedule, to)).status, 200);
  await move('2026-12-30');
  await w.at('2026-12-30').run();
  assert.deepEqual(on.charged(), [], 'two shares nobody has agreed to yet, not one whole charge');
  assert.equal((await sharesOf(w, kid, '2026-12-30')).length, 2);
  for (const slot of [1, 2] as const) await on.agreed(kid, split.id, slot);
  const ended = await on.staff('POST', `splits/${split.id}/end`);
  await on.choose(split.id, { guardianId: lee.id, profileId: theirs, agreed: true, agreedOn: '2026-12-30' });
  assert.ok(ended.endsOn > '2027-01-20');
  await move('2027-01-15');
  await w.at('2027-01-15').run();
  assert.deepEqual(on.charged(), [['82220002', 20900]]);
  // The other way, and back: the first dates count again.
  await w.reset();
  const again = await splitKid(w, { startOn: '2027-02-01', dueOn: '2027-01-20' });
  w.at('2027-01-05');
  for (const to of ['2027-02-10', '2027-01-20']) assert.equal((await decide(again.schedule, to)).status, 200);
  assert.deepEqual((await w.one('select moved from payment_splits where id = $1', [again.split])).moved, {});
});

// ---------------------------------------------------------------------------
// Shares.
// ---------------------------------------------------------------------------

test('a credit comes back when nobody owes the bill, and stays used when somebody paid', async () => {
  for (const paid of [false, true]) {
    await w.reset();
    const kid = await splitKid(w, { hand: [1, 2] });
    await w.pool.query(`insert into tuition_credits (location_id, family_id, member_id, amount_cents, remaining_cents, reason) values ('waunakee', $1, $2, 5000, 5000, 'manual_staff')`, [kid.family, kid.member]);
    await w.run();
    const [first, second] = await sharesOf(w, kid, '2027-01-01');
    if (paid) await on.staff('POST', `shares/${first.id}/record`, { method: 'cash', amountCents: first.amount_cents, paidOn: '2027-01-01', requestKey: 'credit-share-000001' });
    else await on.staff('POST', `shares/${first.id}/waive`, { note: 'Not owed' });
    await on.staff('POST', `shares/${second.id}/waive`, { note: 'Not owed' });
    const item = await w.item(kid, '2027-01-01');
    const left = (await w.one(`select remaining_cents from tuition_credits`)).remaining_cents;
    assert.deepEqual([item.status, item.credit_cents, left], paid ? ['settled', 5000, 0] : ['waived', 0, 5000]);
  }
});

test('a payment that was stopped does not come back on a share that was then paid in cash', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  const lee = (await sharesOf(w, kid, '2027-01-01'))[1];
  await withTx(w.pool as any, client => reconcileWebhookEvent(client, { notificationId: 'n1', eventType: 'net.authorize.payment.fraud.declined', transId: lee.gateway_transaction_id, payload: { responseCode: '1', id: lee.gateway_transaction_id } } as any, '2027-01-02'));
  await on.staff('POST', `shares/${lee.id}/record`, { method: 'cash', amountCents: 10450, paidOn: '2027-01-01', requestKey: 'stopped-share-000001' });
  await w.at('2027-01-03').run();
  const parts = async () => (await w.item(kid, '2027-01-01')).settled_with.filter((part: any) => part.share === lee.id).map((part: any) => part.cents);
  assert.deepEqual(await parts(), [10450]);
  const ref = (await w.one(`select payment_ref::text as ref from manual_payments where claim_key like 'recurring:%:2' and entry_type = 'payment'`)).ref;
  await withTx(w.pool as any, async client => saveOutsideMoneyBack(client, (await loadPaidPayment(client as any, { paymentRef: ref }))!, { claimKey: 'back', type: 'return', transactionId: '7777777', on: '2027-01-04', reason: 'returned' }));
  assert.equal((await sharesOf(w, kid, '2027-01-01'))[1].status, 'paid');
});

test('a bill cannot be opened before it is due by placing a payment', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  await w.run();
  w.at('2027-01-20');
  const paid = await w.deskPaid(kid.family, '2027-01-20', 10450, { memberId: kid.member });
  await assert.rejects(on.staff('POST', 'splits/place-payment', { paymentRef: paid.paymentRef, scheduleId: kid.schedule, dueOn: '2027-02-01', slot: 2 }), { code: 'not_due' });
  await w.at('2027-01-21').run();
  assert.equal(on.charged().length, 1);
});

test('a card fee added after somebody agreed is not taken from them', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  const { split } = await on.save(on.halves(kid, pat, lee));
  const finish = async (slot: 1 | 2) => {
    const token = on.tokenIn((await on.staff('POST', `splits/${split.id}/payers/${slot}/link`)).url);
    return on.link('complete', token, { ...NONCE, agreeKey: (await on.link('open', token)).agreeKey });
  };
  await finish(2);
  await w.pool.query(`update merchant_accounts set pass_through = true, card_fee_bps = 350 where location_id = 'waunakee'`);
  await finish(1);
  await w.at('2027-01-01').run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10763], 'only the payer who was told about the fee');
  const lees = (await sharesOf(w, kid, '2027-01-01'))[1];
  assert.deepEqual([lees.status, lees.reason], ['due', 'share_over_agreed']);
});

// ---------------------------------------------------------------------------
// Who sees what.
// ---------------------------------------------------------------------------

test('contacts one parent added show no phone or email to the other, on every route', async () => {
  await w.reset();
  const kid = await splitKid(w);
  const added = await w.call(login(kid.lee, kid), 'POST', '/v1/family/contacts', { firstName: 'Nan', lastName: 'Oak', relationship: 'Grandmother', phone: '6085550193', email: 'nan@example.test' }, env);
  assert.ok(added.status < 300);
  const third = await addGuardian(w, kid.family, 'Gran');
  const path = `/v1/families/${kid.family}/contacts`;
  for (const who of [kid.pat, third]) {
    const body = await get(who, kid, path);
    const row = body.contacts.find((contact: any) => contact.firstName === 'Nan');
    assert.deepEqual([row.phone, row.email], [null, null], who.email);
  }
  assert.equal((await get(kid.lee, kid, path)).contacts.find((contact: any) => contact.firstName === 'Nan').email, 'nan@example.test');
});

test('after one family bill, a parent’s card and a declined share stay their own', async () => {
  for (const byHand of [false, true]) {
    await w.reset();
    const kid = await splitKid(w, { percent: 37 });
    w.answers.set(kid.lee.profile, ['decline']);
    await w.run();
    const card = await cardOf(kid.pat);
    await on.staff('POST', `splits/${kid.split}/end`);
    await on.choose(kid.split, byHand ? { byHand: true } : { guardianId: kid.pat.id, profileId: card, agreed: true, agreedOn: '2027-01-01' });
    const third = await addGuardian(w, kid.family, 'Gran');
    for (const who of [kid.lee, third]) {
      const wallet = await get(who, kid, '/v1/me/payment-methods');
      assert.ok(!JSON.stringify(wallet).includes(kid.pat.profile.slice(-4)), who.email);
      assert.ok((await w.call(login(who, kid), 'PATCH', `/v1/me/payment-methods/${card}`, { expMonth: 1, expYear: 2090 }, env)).status >= 400);
      assert.ok((await w.call(login(who, kid), 'POST', `/v1/me/payment-methods/${card}/remove`, {}, env)).status >= 400);
    }
    assert.deepEqual((await get(kid.pat, kid, '/v1/me/payment-methods')).methods.map((method: any) => method.id), [card]);
    // Lee's 63% did not go through. Only Lee reads that.
    const share = 20900 - Math.ceil(20900 * 0.37);
    for (const who of [kid.pat, third]) assert.ok(!JSON.stringify(await get(who, kid, '/v1/me/billing')).includes(String(share)), who.email);
    assert.ok(JSON.stringify(await get(kid.lee, kid, '/v1/me/billing')).includes(String(share)));
  }
});

// ---------------------------------------------------------------------------
// The second payer's address, the email, and the link.
// ---------------------------------------------------------------------------

test('a link sent to an address stops working when that address is corrected anywhere', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  const { split } = await on.save(on.halves(kid, pat, lee));
  await on.send(split.id, [2]);
  const token = on.tokenIn(on.sent.at(-1)!.text);
  assert.equal((await on.link('open', token)).state, 'open');
  assert.equal((await w.call(w.login(), 'PATCH', `/v1/desk/members/${kid.member}/guardians/${lee.id}`, { email: 'lee.right@example.test' }, env)).status, 200);
  assert.deepEqual(await on.link('open', token), { state: 'ended', message: 'This link has ended. Please ask the school for a new one.' });
  await assert.rejects(on.link('complete', token, { ...NONCE, agreeKey: 'x' }), { code: 'link_ended' });
  assert.equal((await on.staff('GET', `splits?memberId=${kid.member}`)).splits[0].payers[1].emailed.oldAddress, true);
  assert.equal((await w.rows(`select 1 from payer_payment_methods`)).length, 0);
});

test('two other addresses on one parent: staff choose, and the one not chosen stays', async () => {
  await on.december();
  const { kid, pat } = await on.family();
  await w.pool.query(`update guardians set secondary_email = 'pat.work@example.test', email_2 = 'lee.home@example.test', phone_2 = '+16085550144' where id = $1`, [pat.id]);
  const second = (await on.staff('GET', `splits?memberId=${kid.member}`)).people.find((row: any) => row.id === pat.id).secondContact;
  assert.deepEqual([second.email, second.emails], [null, ['pat.work@example.test', 'lee.home@example.test']]);
  const add = { memberId: kid.member, fromGuardianId: pat.id, firstName: 'Lee', lastName: 'Other' };
  await assert.rejects(on.staff('POST', 'splits/payer', add), { code: 'choose_address' });
  await assert.rejects(on.staff('POST', 'splits/payer', { ...add, lastName: '', email: 'lee.home@example.test' }), { code: 'bad_name' });
  const made = await on.staff('POST', 'splits/payer', { ...add, email: 'lee.home@example.test' }, { actor: desk(['waunakee']) });
  assert.equal(made.email, 'lee.home@example.test');
  const row = await w.one(`select secondary_email, email_2, phone_2 from guardians where id = $1`, [pat.id]);
  assert.deepEqual(row, { secondary_email: 'pat.work@example.test', email_2: null, phone_2: null });
});

test('a second payer whose address is also on the first parent’s record can be set up', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  await w.pool.query(`update guardians set secondary_email = $2, email_2 = $2 where id = $1`, [pat.id, lee.email]);
  const refused: any = await on.staff('POST', 'splits/preview', on.halves(kid, pat, lee)).catch(err => err);
  assert.equal(refused.code, 'same_address');
  const { move } = refused.details;
  assert.deepEqual([move.fromGuardianId, move.toGuardianId, move.email], [pat.id, lee.id, lee.email]);
  await on.staff('POST', 'splits/payer/move-email', { memberId: kid.member, fromGuardianId: move.fromGuardianId, toGuardianId: move.toGuardianId }, { actor: desk(['waunakee']) });
  assert.deepEqual(await w.one(`select secondary_email, email_2, second_contact_moved_to::text as moved from guardians where id = $1`, [pat.id]), { secondary_email: null, email_2: null, moved: lee.id });
  await on.staff('POST', 'splits/preview', on.halves(kid, pat, lee));
  // An owner can also see and clear it on the profile.
  await w.pool.query(`update guardians set email_2 = $2 where id = $1`, [pat.id, lee.email]);
  const edited = await w.call(w.login(), 'PATCH', `/v1/desk/members/${kid.member}/guardians/${pat.id}`, { email2: '' }, env);
  assert.deepEqual([edited.status, edited.body.guardian.email2], [200, '']);
});

test('a card saved on a link that ended meanwhile is not kept', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  const mine = await payerCard(w, kid.family, lee, { isDefault: true });
  const { split } = await on.save(on.halves(kid, pat, lee));
  const url = (await on.staff('POST', `splits/${split.id}/payers/2/link`)).url;
  const token = on.tokenIn(url);
  const { agreeKey } = await on.link('open', token);
  const answer = await on.link('complete', token, { ...NONCE, agreeKey }, () => on.staff('POST', `splits/${split.id}/payers/2/link`));
  assert.equal(answer.state, 'ended');
  assert.match(answer.message, /was not kept/);
  assert.deepEqual(await w.rows(`select payment_profile_id::text as id, is_default from payer_payment_methods where guardian_id = $1`, [lee.id]), [{ id: mine, is_default: true }]);
  assert.equal((await w.rows(`select 1 from split_agreements`)).length, 0);
  assert.equal((await w.rows(`select 1 from payment_profiles where link_status = 'removed'`)).length, 1);
});

test('a payer who finishes late is told which share is still not paid', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family();
  const { split } = await on.save(on.halves(kid, pat, lee));
  await w.at('2027-01-01').run();
  w.at('2027-01-04');
  const says = 'Your January 1, 2027 share of $104.50';
  assert.ok((await on.emails(split.id))[1].text.includes(says));
  await on.send(split.id, [2]);
  const token = on.tokenIn(on.sent.at(-1)!.text);
  const open = await on.link('open', token);
  assert.ok(open.unpaid[0].startsWith(says) && open.unpaid[0].endsWith('Please pay it at the front desk.'));
  const done = await on.link('complete', token, { ...NONCE, agreeKey: open.agreeKey });
  assert.deepEqual([done.state, done.firstChargeOn, done.methodLabel, done.shares[0].yourShareCents, done.unpaid], ['done', '2027-02-01', 'Visa ending 4242', 10450, open.unpaid]);
  assert.doesNotMatch(done.message, /all set/);
});

test('the next charge date is the one the run will use, and there is none while a payment is looked at', async () => {
  await holdWorld();
  const { kid, pat, lee } = await on.family({ dueOn: day(5) });
  for (const payer of [pat, lee]) await payerCard(w, kid.family, payer, { isDefault: true });
  const { split } = await on.save(on.halves(kid, pat, lee));
  for (const slot of [1, 2] as const) await on.agreed(kid, split.id, slot);
  const both = async (payer: Payer) => [(await get(payer, kid, '/v1/me/split')).shares[0], (await get(payer, kid, '/v1/me/payment-methods')).methods.find((row: any) => row.autopay)?.autopay.nextOn ?? null];
  const [share, wallet] = await both(pat);
  assert.deepEqual([share.nextOn, share.nextOnKnown, share.checking, wallet], [day(5), true, false, day(5)]);
  await w.deskPaid(kid.family, day(0), 6000, { memberId: kid.member, payerGuardianId: pat.id, lines: [{ category: 'tuition', description: 'Tuition', amountCents: 6000, memberId: kid.member, membershipId: kid.membership }] });
  const [held] = await both(pat);
  assert.deepEqual([held.nextOnKnown, held.checking], [false, true]);
  const [other, otherWallet] = await both(lee);
  assert.deepEqual([other.nextOn, other.nextOnKnown, other.checking, otherWallet], [day(5), true, false, day(5)]);
  const page = await on.staff('GET', `splits?memberId=${kid.member}`);
  assert.deepEqual(page.splits[0].payers.map((payer: any) => payer.nextCharge), [{ on: null, checking: true }, { on: day(5), checking: false }]);
});

test('the email names the school the way parents know it, and has a real button', async () => {
  await on.december();
  const { kid, pat, lee } = await on.family({ name: 'Ana' });
  const { split } = await on.save(on.halves(kid, pat, lee));
  const [, email] = await on.emails(split.id);
  assert.equal(email.subject, "Your share of Ana's tuition at LVLUP Martial Arts Waunakee");
  assert.ok(email.text.trimEnd().endsWith('LVLUP Martial Arts Waunakee'));
  await on.send(split.id, [2]);
  const { html, text } = on.sent.at(-1)!;
  const token = on.tokenIn(text);
  assert.equal(html.split(`href="`).length, 2);
  assert.ok(html.includes(`#t=${token}"`) && html.includes('>Add a card or bank account</a>'));
  const open = await on.link('open', token);
  assert.equal(open.school, 'LVLUP Martial Arts Waunakee');
  assert.match(open.agreeText, /^I agree that LVLUP Martial Arts Waunakee may charge/);
});

test('the members table shows the card of a family whose cards are one parent’s each', async () => {
  await w.reset();
  const kid = await splitKid(w, { noCard: [1, 2] });
  const other = await w.kid({ cents: 10000 });
  const row = async (id: string) => (await w.call(w.login(), 'GET', '/v1/desk/members-list?school=waunakee', undefined, env)).body.members.find((member: any) => member.id === id);
  assert.equal((await row(kid.member)).cardType, '');
  await payerCard(w, kid.family, kid.pat, { isDefault: true, expYear: 2032 });
  assert.deepEqual([(await row(kid.member)).cardType, (await row(kid.member)).cardExpires], ['card', '2032-12']);
  await payerCard(w, kid.family, kid.lee, { isDefault: true, expYear: 2029 });
  assert.equal((await row(kid.member)).cardExpires, '2029-12', 'of the two, the one that expires first');
  assert.equal((await row(other.member)).cardExpires, '2099-12');
});

test('a split that starts later leaves the bills before it on the card that paid them until now', async () => {
  // [whose card staff said it is, who pays the other bills, what is charged on Jan 1]
  for (const [owner, otherBills, cents] of [['pat', 'pat', 20900], ['pat', null, 20900], ['lee', 'pat', 0], [null, 'pat', 0]] as const) {
    const say = `card: ${owner}, other bills: ${otherBills}`;
    await on.december();
    const { kid, pat, lee } = await on.family({ name: 'Ana', dueOn: '2027-01-01' });
    const card = await on.familyCard(kid, '81110007', true);
    const guardian = { pat, lee };
    const { preview, split } = await on.save(on.halves(kid, pat, lee, {
      startOn: '2027-02-01', owners: owner ? [{ profileId: card, guardianId: guardian[owner].id }] : [], otherBillsGuardianId: otherBills && guardian[otherBills].id,
    }));
    const [before] = preview.otherBills;
    assert.equal(before.dueOn, '2027-01-01', say);
    if (cents) assert.match(before.text, /^Ana's January 1, 2027 bill is not split\. Pat Sample pays all \$209\.00\. It will be charged to Visa ending \d{4} on January 1, 2027\.$/, say);
    else assert.match(before.text, /The \$209\.00 will NOT be charged\./, say);
    await w.at('2027-01-01').run();
    assert.deepEqual(on.charged(), cents ? [['81110007', cents]] : [], say);
    if (!cents) continue;
    assert.equal((await w.one(`select payer_guardian_id::text as id from manual_payments where family_id = $1 limit 1`, [kid.family])).id, pat.id);
    // The shares still need each parent's own yes. The old card is not enough for them.
    await w.at('2027-02-01').run();
    assert.equal(on.charged().length, 1, say);
    assert.ok((await sharesOf(w, { ...kid }, '2027-02-01')).every((row: any) => row.status === 'due'), String(split.id));
  }
});
