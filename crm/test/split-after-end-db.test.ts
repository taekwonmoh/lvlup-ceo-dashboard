/** After a split has ended and one parent pays the whole bill: whose bill, card, and messages it is from then on. Invented families, no network. */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { reconcileWebhookEvent } from '../src/authnet-webhook.ts';
import { handleCardRescue, handlePublicCardRescue, rescueSecret, signRescueToken } from '../src/card-rescue.ts';
import { handleCardUpdateLinks, handlePublicCardUpdate } from '../src/card-update-links.ts';
import { chicagoToday } from '../src/dates.ts';
import { sqlClaimStore } from '../src/gateway-claim.ts';
import { handleOneOffCharge } from '../src/one-off-charge.ts';
import { handlePosCharge } from '../src/pos-charge.ts';
import { withTx } from '../src/query.ts';
import { makeWorld, type World } from './billing-world.ts';
import { env, OWNER, splitCalls } from './split-calls.ts';
import { addGuardian, agreeWhole, payerCard, splitKid, type Payer, type SplitInput, type SplitKid } from './split-world.ts';

let w: World;
let on: ReturnType<typeof splitCalls>;
before(async () => { w = await makeWorld('crm_split_after_end_test'); on = splitCalls(w); });
after(async () => { await w.pool.end(); });

const LINKS = {
  ...env, CRM_TOKEN_SECRET: 'local-secret', CARD_UPDATE_LINKS_ENABLED: '1', PAYMENT_DECLINE_NOTICES_ENABLED: '1', PAYMENT_DUNNING_ENABLED: '1', PAYMENT_RECEIPTS_ENABLED: '1', POS_CHARGES_ENABLED: '1',
  RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>',
};
const cardOf = async (payer: Payer) => (await w.one(`select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1 order by assigned_at desc limit 1`, [payer.id])).id as string;
const pays = async (payer: Payer, day = '2027-01-01') => ({ guardianId: payer.id, profileId: await cardOf(payer), agreed: true, agreedOn: day });
const page = (kid: SplitKid) => on.staff('GET', `splits?memberId=${kid.member}`);
const billing = async (payer: Payer, kid: SplitKid) =>
  JSON.stringify((await w.call(w.login({ role: 'guardian', email: payer.email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined } as any), 'GET', '/v1/me/billing', undefined, env)).body);
/** January was split. Lee pays the whole bill from February on. Pat is the family's first payer. */
async function leePays(input: SplitInput = {}): Promise<SplitKid> {
  await w.reset();
  const kid = await splitKid(w, input);
  await w.run();
  await on.staff('POST', `splits/${kid.split}/end`);
  await on.choose(kid.split, await pays(kid.lee));
  w.charges.length = 0;
  return kid;
}

test('who pays can be changed after it was chosen, and the next bill goes to the new person', async () => {
  const kid = await leePays();
  const { otherBills } = await page(kid);
  assert.deepEqual(otherBills.choices, [{ splitId: kid.split, guardianId: kid.lee.id, name: 'Lee Sample', inFamily: true, byHand: false }]);
  assert.deepEqual(otherBills.bills.map((bill: any) => [bill.decidedBy, bill.splitId, bill.payerName]), [['choice', kid.split, 'Lee Sample']]);
  // The other way to pick a payer is for other bills. It says so and saves nothing.
  await assert.rejects(on.staff('POST', `splits/${kid.split}/other-bills`, { guardianId: kid.pat.id }), { code: 'nothing_to_change' });
  assert.equal((await w.one(`select other_bills_guardian_id as id from payment_splits where id = $1`, [kid.split])).id, null);

  await w.at('2027-02-01').run();
  assert.deepEqual(on.charged(), [[kid.lee.profile, 20900]]);
  await assert.rejects(on.choose(kid.split, await pays(kid.pat)), { code: 'already_chosen' });
  const change = { ...await pays(kid.pat, '2027-02-02'), change: true };
  w.at('2027-02-02');
  await assert.rejects(on.staff('POST', `splits/${kid.split}/choose`, change), { code: 'preview_changed' });
  await assert.rejects(on.choose(kid.split, { ...change, profileId: await cardOf(kid.lee) }), { code: 'method_not_found' });
  const seen = await on.choose(kid.split, change);
  assert.deepEqual(seen.otherBills.map((bill: any) => [bill.dueOn, bill.payerName, bill.chargeOn]), [['2027-03-01', 'Pat Sample', '2027-03-01']]);
  assert.equal((await page(kid)).otherBills.choices[0].name, 'Pat Sample');
  const audit = (await w.one(`select detail from audit_log where action = 'split_whole_payer_changed'`)).detail;
  assert.deepEqual([audit.guardianId, audit.was.guardianId], [kid.pat.id, kid.lee.id]);

  w.charges.length = 0;
  await w.at('2027-03-01').run();
  assert.deepEqual(on.charged(), [[kid.pat.profile, 20900]]);
  // Then by hand, and back to a card.
  w.at('2027-03-02');
  await on.choose(kid.split, { byHand: true, change: true });
  assert.deepEqual((await page(kid)).otherBills.choices.map((row: any) => row.byHand), [true]);
  await assert.rejects(on.staff('POST', `splits/${kid.split}/other-bills`, { guardianId: kid.pat.id }), { code: 'nothing_to_change' });
  await w.at('2027-04-01').run();
  assert.equal(w.charges.length, 1, 'April is collected at the desk');
  await on.choose(kid.split, { ...await pays(kid.lee, '2027-04-01'), change: true });
  await w.at('2027-04-02').run();
  assert.deepEqual(on.charged().at(-1), [kid.lee.profile, 20900]);
});

test('changing who pays leaves a declined bill with the person whose card it was', async () => {
  const kid = await leePays();
  w.answers.set(kid.lee.profile, ['decline']);
  await w.at('2027-02-01').run();
  w.at('2027-02-02');
  const seen = await on.choose(kid.split, { ...await pays(kid.pat, '2027-02-02'), change: true });
  assert.deepEqual(seen.otherBills.map((bill: any) => [bill.dueOn, bill.payerName, bill.unpaid, bill.decidedBy]), [['2027-02-01', 'Lee Sample', true, 'earlier'], ['2027-03-01', 'Pat Sample', false, 'choice']]);
  w.charges.length = 0;
  await w.through('2027-02-02', '2027-02-10');
  assert.deepEqual(on.charged(), [[kid.lee.profile, 20900]]);
  await w.at('2027-03-01').run();
  assert.deepEqual(on.charged().at(-1), [kid.pat.profile, 20900]);
});

test('two people changing who pays at once do not undo each other unseen', async () => {
  const kid = await leePays();
  const mine = { ...await pays(kid.pat), change: true };
  const { previewKey } = await on.staff('POST', `splits/${kid.split}/choose-preview`, mine);
  await on.choose(kid.split, { byHand: true, change: true });
  await assert.rejects(on.staff('POST', `splits/${kid.split}/choose`, { ...mine, previewKey }), { code: 'preview_changed' });
});

test('a new split that starts later leaves the bills before it with the person who can be changed', async () => {
  const kid = await leePays();
  await on.save(on.halves(kid, kid.pat, kid.lee, { startOn: '2027-04-01' }));
  assert.deepEqual((await page(kid)).otherBills.choices.map((row: any) => row.name), ['Lee Sample']);
  await on.choose(kid.split, { ...await pays(kid.pat), change: true });
  await w.at('2027-02-01').run();
  assert.deepEqual(on.charged(), [[kid.pat.profile, 20900]]);
  // Once no bill is left before the new split there is nothing to change.
  await w.at('2027-03-01').run();
  await assert.rejects(on.choose(kid.split, { byHand: true, change: true }), { code: 'nothing_to_change' });
});

test('the sibling’s payer can still be picked, and that does not touch the chosen bill', async () => {
  const kid = await leePays();
  const ben = await w.kid({ family: kid.family, name: 'Ben', cents: 15000, card: false, dueOn: '2027-02-01' });
  assert.deepEqual((await page(kid)).otherBills.bills.map((bill: any) => bill.decidedBy).sort(), ['choice', 'other_bills']);
  await on.staff('POST', `splits/${kid.split}/other-bills`, { guardianId: kid.pat.id });
  await agreeWhole(w, kid, kid.pat, ben, 15000);
  await w.at('2027-02-01').run();
  assert.deepEqual(on.charged().sort(), [[kid.pat.profile, 15000], [kid.lee.profile, 20900]].sort());
});

test('a receipt for something bought on one parent’s card goes to that parent, also after the split has ended', async () => {
  const kid = await leePays();
  await w.pool.query(`insert into payment_receipt_settings (location_id, email_receipts) values ('waunakee', true) on conflict (location_id) do update set email_receipts = true`);
  const sent: any[] = [];
  const followUp = { env: LINKS, emailSender: async (mail: any) => { sent.push(mail); return { id: 'x' }; } } as any;
  let id = 70000000;
  const gateway = (async () => new Response(JSON.stringify({ transactionResponse: { responseCode: '1', transId: String(++id) }, messages: { resultCode: 'Ok' } }))) as unknown as typeof fetch;
  const with_ = { actor: OWNER, env: LINKS as any, db: w.pool as any, store: sqlClaimStore(w.pool as any), fetch: gateway, followUp };
  const card = await cardOf(kid.lee);
  const sale: any = await handlePosCharge({ ...with_, method: 'POST', parts: ['v1', 'pos', 'charge'], body: {
    memberId: kid.member, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: 'pos-after-end-1', expectedTotalCents: 2638, lineItems: [{ kind: 'item', category: 'retail', description: 'Birthday surprise gloves', amountCents: 2500 }],
  } });
  const one: any = await handleOneOffCharge({ ...with_, body: {
    memberId: kid.member, locationId: 'waunakee', paymentMethodId: card, idempotencyKey: 'one-after-end-1', expectedTotalCents: 4000, category: 'private_lessons', description: 'Lesson', amountCents: 4000,
  } });
  assert.deepEqual([sale.body.charged, one.body.charged, sale.body.receiptEmail, one.body.receiptEmail], [true, true, 'sent', 'sent']);
  assert.deepEqual(sent.map(mail => mail.to), [kid.lee.email, kid.lee.email]);
  assert.ok(sent.every(mail => JSON.stringify(mail).includes(kid.lee.profile.slice(-4))));
  await w.pool.query(`update payment_receipt_settings set email_receipts = false`);
  // A register sale emailed later finds the same person from the payment.
  const ref = (await w.one(`select payment_ref::text as id from manual_payments where claim_key = 'pos-after-end-1'`)).id;
  const read = await w.call(w.login(), 'GET', `/v1/pro-shop/sales/${ref}`, undefined, env);
  assert.equal(read.body.sale.email, kid.lee.email);
});

test('no link that saves a family card is made, sent, or opened where each card is one parent’s own', async () => {
  for (const cardGone of [false, true]) {
    const kid = await leePays();
    w.answers.set(kid.lee.profile, ['decline']);
    await w.at('2027-02-01').run();
    // Also when the one who pays has no card left: a card of nobody's would never be charged.
    if (cardGone) {
      await w.pool.query(`delete from payer_payment_methods where family_id = $1`, [kid.family]);
      await w.pool.query(`update payment_profiles set link_status = 'removed'`);
    }
    const rescue = await w.one(`select id::text as id, link_nonce, link_expires_at from declined_card_rescues`);
    const sent: any[] = [];
    const deps = { env: LINKS, emailSender: async (mail: any) => { sent.push(mail); return { id: 'x' }; } } as any;
    for (const action of ['link', 'send']) {
      await assert.rejects(handleCardRescue({ method: 'POST', parts: ['v1', 'billing', 'card-rescue', rescue.id, action], actor: OWNER, body: {}, pool: w.pool as any, env: LINKS as any, followUp: deps }), { code: 'own_cards' }, action);
    }
    // A link that was sent before.
    const token = signRescueToken(rescueSecret(LINKS as any), rescue.link_nonce, Math.floor(new Date(rescue.link_expires_at).getTime() / 1000));
    const before = await w.one(`select count(*)::int as n from payment_profiles`);
    const vault = (async () => { throw new Error('nothing may be saved'); }) as any;
    const open = (method: string, step?: string) => handlePublicCardRescue({ method, parts: ['v1', 'public', 'card-rescue', token, ...(step ? [step] : [])], body: { opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value-1234567890' } }, pool: w.pool as any, env: LINKS as any, vault });
    const shown = (await open('GET')).body as any;
    assert.deepEqual([shown.valid, shown.amountCents, shown.last4], [false, undefined, undefined]);
    for (const step of ['open', 'complete']) await assert.rejects(open('POST', step), { code: 'link_ended' }, step);

    const update = (parts: string[], body: Record<string, unknown>) => handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links', ...parts], actor: OWNER, body, pool: w.pool as any, env: LINKS as any, outbound: deps });
    await assert.rejects(update([], { memberId: kid.member }), { code: 'own_cards' });
    await assert.rejects(update(['send'], { memberId: kid.member, channel: 'email' }), { code: 'own_cards' });
    await assert.rejects(update(['bulk'], { memberIds: [kid.member] }), { code: 'no_members' });
    const old = 'k'.repeat(43);
    await w.pool.query(`insert into card_update_links (token, member_id, status, expires_at) values ($1, $2, 'pending', now() + interval '3 days') on conflict (token) do update set member_id = excluded.member_id`, [old, kid.member]);
    const visit = (method: string, step?: string) => handlePublicCardUpdate({ method, parts: ['v1', 'public', 'card-update', old, ...(step ? [step] : [])], body: {}, pool: w.pool as any, env: LINKS as any, vault });
    assert.equal(((await visit('GET')).body as any).valid, false);
    await assert.rejects(visit('POST', 'complete'), { code: 'link_ended' });
    assert.deepEqual([sent.length, await w.one(`select count(*)::int as n from payment_profiles`)], [0, before]);

    // What staff are told to do works: a new card of the payer's own, then this bill goes through.
    const fresh = await payerCard(w, kid.family, kid.lee, { assignedBy: 'desk@example.test' });
    w.at('2027-02-02');
    await on.choose(kid.split, { guardianId: kid.lee.id, profileId: fresh, agreed: true, agreedOn: '2027-02-02', change: true });
    w.charges.length = 0;
    await w.through('2027-02-02', '2027-02-08');
    assert.deepEqual(on.charged(), [[kid.lee.profile, 20900]]);
    await w.at('2027-03-01').run();
    assert.deepEqual(on.charged().at(-1), [kid.lee.profile, 20900]);
  }
});

test('an ordinary family still gets both links', async () => {
  await w.reset();
  const kid = await w.kid();
  w.answers.set(kid.profile, ['decline']);
  await w.run();
  const { id } = await w.one(`select id::text as id from declined_card_rescues`);
  assert.ok(((await handleCardRescue({ method: 'POST', parts: ['v1', 'billing', 'card-rescue', id, 'link'], actor: OWNER, body: {}, pool: w.pool as any, env: LINKS as any })).body as any).link.url);
  assert.equal((await handleCardUpdateLinks({ method: 'POST', parts: ['v1', 'card-update-links'], actor: OWNER, body: { memberId: kid.member }, pool: w.pool as any, env: LINKS as any })).status, 201);
});

test('staff can add a card for whoever pays the whole bill, also when they were not one of the two', async () => {
  const kid = await leePays();
  const gran = await addGuardian(w, kid.family, 'Gran');
  await payerCard(w, kid.family, gran);
  await on.choose(kid.split, { ...await pays(gran), change: true });
  await w.pool.query(`delete from payer_payment_methods where family_id = $1`, [kid.family]);
  await w.pool.query(`update payment_profiles set link_status = 'removed'`);
  const list = await w.call(w.login(), 'GET', `/v1/payment-methods?memberId=${kid.member}`, undefined, env);
  assert.ok(JSON.stringify(list.body).includes(gran.id));
});

test('a whole bill that is confirmed later is saved with the parent whose card it was', async () => {
  for (const how of ['staff', 'staff, card removed', 'notice'] as const) {
    const kid = await leePays();
    const last4 = kid.lee.profile.slice(-4);
    w.answers.set(kid.lee.profile, ['drop']);
    await w.at('2027-02-01').run();
    await w.pool.query(`update recurring_billing_items set updated_at = now() - interval '1 hour'`);
    if (how === 'staff, card removed') {
      await w.pool.query(`delete from payer_payment_methods where guardian_id = $1`, [kid.lee.id]);
      await w.pool.query(`update payment_profiles set link_status = 'removed' where payment_profile_id = $1`, [kid.lee.profile]);
    }
    if (how === 'notice') {
      const [charge] = w.charges;
      await withTx(w.pool as any, client => reconcileWebhookEvent(client, { notificationId: 'n9', eventType: 'net.authorize.payment.authcapture.created', transId: '40099900011', payload: { responseCode: 1, id: '40099900011', invoiceNumber: charge.invoice, authAmount: charge.cents / 100 } } as any, '2027-02-01'));
    } else {
      const done = await w.call(w.login(), 'POST', '/v1/billing/charges-to-check/' + encodeURIComponent(`recurring:${kid.schedule}:2027-02-01`), { outcome: 'charged', transactionId: '40099900011' });
      assert.equal(done.body.charged, true, how);
    }
    const saved = await w.one(`select payer_guardian_id::text as payer, last4, amount_cents from manual_payments where gateway_trans_id = '40099900011'`);
    assert.deepEqual([saved.payer, saved.last4, saved.amount_cents], [kid.lee.id, last4, 20900], how);
    assert.ok(!(await billing(kid.pat, kid)).includes(last4), how);
    assert.ok((await billing(kid.lee, kid)).includes(last4), how);
  }
});
