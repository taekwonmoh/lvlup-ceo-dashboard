/** Setting up, changing, and ending a split, the setup emails, the private link, and what each payer agrees to. Invented families, no network. */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import { importStaging } from '../src/import-job.ts';
import type { OutboundDeps } from '../src/outbound.ts';
import { withTx } from '../src/query.ts';
import { handleMemberSplit, handleSplits } from '../src/split-routes.ts';
import { handlePublicSplitSetup } from '../src/split-setup.ts';
import { ENV, makeWorld, type Kid, type World } from './billing-world.ts';
import { addGuardian, payerCard, paymentsOf, sharesOf, splitKid, splitsOn, type Payer } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_setup_test'); });
after(async () => { await w.pool.end(); });

const env = { ...ENV, MANUAL_PAYMENTS_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' } as any;
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, platformRole: 'owner', canFinance: true } as unknown as Actor;
const desk = (locationIds: string[]) => ({ role: 'staff', email: 'desk@example.test', locationIds, familyIds: [], memberId: null, platformRole: 'front_desk', access: { billing: true, pos: true } }) as unknown as Actor;
const parent = (payer: Payer, kid: Kid) => ({ role: 'guardian', email: payer.email, locationIds: [], familyIds: [kid.family], memberId: null }) as unknown as Actor;

type Sent = { to: string; subject: string; text: string };
const sent: Sent[] = [];
let mail: 'ok' | 'fail' = 'ok';
const outbound: OutboundDeps = {
  emailSender: async message => {
    if (mail === 'fail') throw new Error('down');
    sent.push({ to: message.to, subject: message.subject, text: String(message.text) });
    return { providerMessageId: `m${sent.length}` };
  },
};
const now = () => new Date(w.today() + 'T12:00:00Z');
async function staff(method: string, path: string, body: Record<string, unknown> = {}, over: { actor?: Actor; env?: any } = {}): Promise<any> {
  const url = new URL('http://x/v1/billing/' + path);
  return (await handleSplits({
    method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: over.actor || OWNER, body, pool: w.pool as any, env: over.env || env, deps: w.deps(), outbound, now: now(),
  })).body;
}
const portal = async (payer: Payer, kid: Kid, body?: Record<string, unknown>) =>
  (await handleMemberSplit({ method: body ? 'POST' : 'GET', actor: parent(payer, kid), body: body || {}, pool: w.pool as any, env, now: now() })).body as any;
let cards = 0;
const link = async (step: 'open' | 'complete', token: string, body: Record<string, unknown> = {}) => (await handlePublicSplitSetup({
  parts: ['v1', 'public', 'split-setup', step], body: { token, ...body }, pool: w.pool as any, env, clientIp: `10.0.0.${++cards % 250}`, now: now(),
  vault: (async () => ({ customerProfileId: `95${cards}`, customerPaymentProfileId: `96${cards}`, mode: 'live' })) as any,
  fetchProfile: (async () => ({ paymentMethods: [{ customerPaymentProfileId: `96${cards}`, type: 'card', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2099 }] })) as any,
  gatewayDeps: { fetch: (async () => new Response(JSON.stringify({ publicClientKey: 'client-key', messages: { resultCode: 'Ok', message: [] } }))) as any } as any,
})).body as any;

/** A family with a second parent and nothing split yet. */
async function family(over: Parameters<World['kid']>[0] = {}) {
  const kid = await w.kid({ cents: 20900, card: false, ...over });
  const pat = await w.one(`select g.id::text as id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and gf.role = 'payer'`, [kid.family]) as Payer;
  return { kid, pat, lee: await addGuardian(w, kid.family, 'Lee') };
}
const halves = (kid: Kid, pat: Payer, lee: Payer, over: Record<string, unknown> = {}) => ({
  memberId: kid.member, payers: [{ guardianId: pat.id }, { guardianId: lee.id }], share: { kind: 'percent', firstPercent: 50 }, ...over,
});
async function save(body: Record<string, unknown>, actor?: Actor) {
  const preview = await staff('POST', 'splits/preview', body, { actor });
  return { preview, split: (await staff('POST', 'splits', { ...body, previewKey: preview.previewKey }, { actor })).split };
}
/** Staff look at the next charges, then save who pays the whole bill. */
const chooseWho = async (split: string, body: Record<string, unknown>) =>
  staff('POST', `splits/${split}/choose`, { ...body, previewKey: (await staff('POST', `splits/${split}/choose-preview`, body)).previewKey });
/** Waunakee already collects in the CRM, and January is not billed yet. */
async function december() {
  await w.reset();
  await splitsOn(w);
  await w.startOn('waunakee', '2026-12-20');
  w.at('2026-12-28');
}
const count = async (table: string) => Number((await w.one(`select count(*) as n from ${table}`)).n);

test('the preview saves nothing, and saving gives what it said', async () => {
  await december();
  const { kid, pat, lee } = await family();
  await payerCard(w, kid.family, pat);
  const preview = await staff('POST', 'splits/preview', halves(kid, pat, lee));
  assert.deepEqual([await count('payment_splits'), await count('audit_log')], [0, 0]);
  assert.equal(preview.startOn, '2027-01-01');
  const [bill] = preview.bills;
  assert.deepEqual([bill.dueOn, bill.tuitionCents, bill.collector, bill.shares.map((share: any) => [share.amountCents, share.charged, share.reason])],
    ['2027-01-01', 20900, 'crm', [[10450, false, 'share_not_agreed'], [10450, false, 'share_no_method']]]);
  assert.match(bill.shares[1].text, /will NOT be charged/);
  await assert.rejects(staff('POST', 'splits', { ...halves(kid, pat, lee), previewKey: 'old' }), { code: 'preview_changed' });
  assert.equal(await count('payment_splits'), 0);
  const { split } = await save(halves(kid, pat, lee));
  assert.deepEqual(split.payers.map((payer: any) => payer.state), ['needs_agreement', 'needs_method']);
  assert.equal(split.ready, false);
  // Nobody is charged and nobody is billed for the other's half.
  await w.at('2027-01-01').run();
  assert.equal(w.charges.length, 0);
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map(row => [row.status, row.amount_cents, row.reason]), [['due', 10450, 'share_not_agreed'], ['due', 10450, 'share_no_method']]);
  await assert.rejects(staff('POST', 'splits/preview', halves(kid, pat, lee)), { code: 'already_split' });
});

test('what the preview refuses', async () => {
  await december();
  const { kid, pat, lee } = await family();
  const ask = (over: Record<string, unknown>) => staff('POST', 'splits/preview', halves(kid, pat, lee, over));
  await assert.rejects(ask({ payers: [{ guardianId: pat.id }, { guardianId: pat.id }] }), { code: 'bad_split' });
  await assert.rejects(ask({ share: { kind: 'percent', firstPercent: 50.5 } }), { code: 'bad_split' });
  await assert.rejects(ask({ share: { kind: 'fixed', slot: 1, cents: 0 } }), { code: 'bad_split' });
  await assert.rejects(ask({ startOn: '2026-12-01' }), { code: 'too_early' });
  const stranger = await family();
  await assert.rejects(ask({ payers: [{ guardianId: pat.id }, { guardianId: stranger.lee.id }] }), { code: 'bad_split' });
  await w.pool.query(`update guardians set secondary_email = $2 where id = $1`, [pat.id, lee.email]);
  await assert.rejects(ask({}), { code: 'same_address' });
  await w.pool.query(`update guardians set secondary_email = null where id = $1`, [pat.id]);
  await assert.rejects(staff('POST', 'splits/preview', halves(kid, pat, lee), { actor: desk(['verona']) }), { status: 404 });
  await assert.rejects(staff('POST', 'splits/preview', halves(kid, pat, lee), { actor: { ...desk(['waunakee']), access: { pos: true } } as any }), { status: 403 });
  await w.kid({ family: kid.family, location: 'verona', card: false });
  await assert.rejects(staff('POST', 'splits/preview', halves(kid, pat, lee, { allStudents: true }), { actor: desk(['waunakee']) }), { code: 'other_school' });
  // Two students on one membership are split together or not at all.
  const twin = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Twin', 'Sample', 'active') returning id`, [kid.family])).id;
  await w.pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [kid.membership, twin]);
  await assert.rejects(ask({}), { code: 'shared_plan' });
  assert.equal((await ask({ allStudents: true })).bills.length, 2);
});

test('a fixed amount: the other payer pays the rest, and a school on GymDesk is not charged here', async () => {
  await december();
  const { kid, pat, lee } = await family({ location: 'verona' });
  const { preview } = await save(halves(kid, pat, lee, { share: { kind: 'fixed', slot: 2, cents: 5000 } }));
  assert.deepEqual(preview.bills[0].shares.map((share: any) => [share.amountCents, share.charged]), [[15900, false], [5000, false]]);
  assert.equal(preview.bills[0].collector, 'gymdesk');
  assert.match(preview.notes.join(' '), /GymDesk still collects for Verona.*charges nothing until/);
  const [email] = (await staff('GET', `splits/${(await w.one('select id::text as id from payment_splits')).id}/emails`)).emails;
  assert.match(email.text, /We will confirm the date of your first charge/);
  assert.doesNotMatch(email.text, /January 1,/);
});

test('an existing card belongs to nobody until staff say whose it is', async () => {
  await december();
  const { kid, pat, lee } = await family({ card: true });
  const page = await staff('GET', `splits?memberId=${kid.member}`);
  assert.deepEqual(page.methods.map((method: any) => method.owner), [null]);
  const profileId = page.methods[0].id;
  const without = await staff('POST', 'splits/preview', halves(kid, pat, lee));
  assert.deepEqual(without.bills[0].shares.map((share: any) => share.reason), ['share_no_method', 'share_no_method']);
  const { split } = await save(halves(kid, pat, lee, { owners: [{ profileId, guardianId: lee.id }] }));
  assert.deepEqual(split.payers.map((payer: any) => payer.state), ['needs_method', 'needs_agreement']);
  await staff('POST', `splits/methods/${profileId}/owner`, { memberId: kid.member, guardianId: pat.id });
  assert.deepEqual((await staff('GET', `splits?memberId=${kid.member}`)).splits[0].payers.map((payer: any) => payer.state), ['needs_agreement', 'needs_method']);
  // A card the other payer added for themselves cannot be handed over.
  const own = await payerCard(w, kid.family, lee);
  await assert.rejects(staff('POST', `splits/methods/${own}/owner`, { memberId: kid.member, guardianId: pat.id }), { code: 'private_method' });
});

test('the second contact becomes the second payer, and the first parent stops getting mail there', async () => {
  await december();
  const kid = await w.kid({ card: false });
  const pat = await w.one(`update guardians set secondary_email = 'lee.second@example.test', email_2 = 'lee.second@example.test', phone_2 = '+16085550122'
    where id = (select guardian_id from guardian_families where family_id = $1) returning id::text as id, email`, [kid.family]);
  const person = (await staff('GET', `splits?memberId=${kid.member}`)).people[0];
  assert.deepEqual(person.secondContact, { email: 'lee.second@example.test', emails: ['lee.second@example.test'], phone: '+16085550122' });
  const typed = { memberId: kid.member, fromGuardianId: pat.id, firstName: 'Lee', lastName: 'Sample' };
  await assert.rejects(staff('POST', 'splits/payer', { ...typed, email: 'other@example.test' }, { actor: desk(['waunakee']) }), { status: 403 });
  const made = await staff('POST', 'splits/payer', typed, { actor: desk(['waunakee']) });
  assert.equal(made.email, 'lee.second@example.test');
  const rows = await w.rows(`select g.id::text as id, g.email, g.secondary_email, g.email_2, g.phone, g.phone_2, g.second_contact_moved_to::text as moved, gf.role::text as role
    from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 order by gf.role::text = 'payer' desc`, [kid.family]);
  assert.deepEqual(rows.map(row => [row.role, row.email, row.secondary_email, row.email_2, row.phone, row.phone_2, row.moved]),
    [['payer', pat.email, null, null, null, null, made.guardianId], ['contact', 'lee.second@example.test', null, null, '+16085550122', null, null]]);
  await assert.rejects(staff('POST', 'splits/payer', { memberId: kid.member, firstName: 'Lee', lastName: 'Sample', email: 'lee.second@example.test' }), { code: 'already_here' });
  // GymDesk still has the old second contact. Loading the parent again, for a new household, does not put it back.
  await w.pool.query(`update guardian_families set role = 'contact' where guardian_id = $1`, [pat.id]);
  const line = {
    memberId: '9900', firstName: 'Newkid', lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: pat.email, email2: 'lee.second@example.test', phone2: '+16085550122',
    locationId: 'waunakee', plan: 'Standard', amountCents: 5000, nextBillOn: '2027-02-01', paidThroughOn: null, prepaid: false, discountBps: 0, discountBlank: true, billingCadence: 'monthly',
    lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false,
    firebaseFamilyId: null, firebaseFamilyScheme: '', firebaseStudentKey: 'waunakee:9900', subscriptionId: '', explicitNextBillOn: '2027-02-01',
  };
  await withTx(w.pool as any, client => importStaging(client as any, { members: [line] as any, profiles: [], holds: [], waivers: [], rejected: [] }));
  assert.equal((await w.rows(`select 1 from members where first_name = 'Newkid'`)).length, 1);
  assert.deepEqual(await w.one('select secondary_email, email_2, phone_2 from guardians where id = $1', [pat.id]), { secondary_email: null, email_2: null, phone_2: null });
});

test('the setup emails: each payer reads their own half, and nothing says sent that was not', async () => {
  await december();
  sent.length = 0;
  const { kid, pat, lee } = await family({ name: 'Avery' });
  const { split } = await save(halves(kid, pat, lee));
  assert.equal(sent.length, 0);
  const { emails } = await staff('GET', `splits/${split.id}/emails`);
  assert.deepEqual(emails.map((email: any) => [email.slot, email.to, email.canSend]), [[1, pat.email, true], [2, lee.email, true]]);
  for (const [email, other] of [[emails[0], 'Lee'], [emails[1], 'Pat']]) {
    assert.match(email.text, /Avery's tuition is \$209\.00 each month\. It is set up as two payments, and your share is 50%, \$104\.50 each month\./);
    assert.match(email.text, /Your first charge is on January 1, 2027/);
    assert.doesNotMatch(email.text + email.subject, new RegExp(other));
    assert.doesNotMatch(email.text, /https?:/, 'staff never see the private link');
  }
  const send = emails.map(({ slot, emailKey }: any) => ({ slot, emailKey }));
  await assert.rejects(staff('POST', `splits/${split.id}/emails/send`, { send: [{ slot: 1, emailKey: 'x' }], requestKey: 'split-press-000000001' }), { code: 'email_changed' });
  mail = 'fail';
  const failed = await staff('POST', `splits/${split.id}/emails/send`, { send: [send[1]], requestKey: 'split-press-000000001' });
  mail = 'ok';
  assert.equal(failed.results[0].sent, false);
  assert.match(failed.results[0].message, /^Could not send\./);
  assert.equal((await staff('GET', `splits?memberId=${kid.member}`)).splits[0].payers[1].emailed.sent, false);
  const press = { send, requestKey: 'split-press-000000002' };
  assert.deepEqual((await staff('POST', `splits/${split.id}/emails/send`, press)).results.map((row: any) => row.message), [`Sent to ${pat.email}.`, `Sent to ${lee.email}.`]);
  // The same press again sends nothing twice.
  assert.deepEqual((await staff('POST', `splits/${split.id}/emails/send`, press)).results.map((row: any) => row.sent), [true, true]);
  assert.deepEqual(sent.map(row => row.to), [pat.email, lee.email]);
  assert.deepEqual((await staff('GET', `splits?memberId=${kid.member}`)).splits[0].payers.map((payer: any) => [payer.emailed.sent, payer.emailed.on]), [[true, '2026-12-28'], [true, '2026-12-28']]);
  const off = await staff('POST', `splits/${split.id}/emails/send`, { send, requestKey: 'split-press-000000003' }, { env: { ...env, EMAIL_DELIVERY_ENABLED: '0' } });
  assert.deepEqual(off.results.map((row: any) => row.message), Array(2).fill('Could not send. Sending email is turned off.'));
  assert.equal(sent.length, 2);
});

test('a card fee is named before anybody agrees, and it is the fee that is charged', async () => {
  await december();
  await w.pool.query(`update merchant_accounts set pass_through = true where location_id = 'waunakee'`);
  const { kid, pat, lee } = await family();
  await payerCard(w, kid.family, pat);
  const { split } = await save(halves(kid, pat, lee));
  const { emails } = await staff('GET', `splits/${split.id}/emails`);
  assert.match(emails[0].text, /Paying by card adds a fee of \$3\.13\. Paying from a bank account adds \$0\.50\./);
  assert.match(split.payers[0].agreeText, /adds a fee of \$3\.13/);
  await staff('POST', `splits/${split.id}/payers/1/agreed`, { agreedOn: '2026-12-28', agreeKey: split.payers[0].agreeKey });
  await w.at('2027-01-01').run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10763]);
});

test('the private link: a card and a tick, once, and then only that payer is charged', async () => {
  await december();
  sent.length = 0;
  const { kid, pat, lee } = await family({ name: 'Avery' });
  const { split } = await save(halves(kid, pat, lee));
  const { emails } = await staff('GET', `splits/${split.id}/emails`);
  await staff('POST', `splits/${split.id}/emails/send`, { send: [{ slot: 2, emailKey: emails[1].emailKey }], requestKey: 'split-press-000000004' });
  const token = /#t=([\w-]+)/.exec(sent[0].text)![1];
  assert.doesNotMatch(JSON.stringify(await w.rows('select * from split_setup_links')), new RegExp(token), 'only a fingerprint of the link is kept');
  const page = await link('open', token);
  assert.equal(page.state, 'open');
  assert.deepEqual(page.shares, [{ students: ['Avery'], yourShareCents: 10450, every: 'each month', changes: [] }]);
  assert.match(page.agreeKey, /^[0-9a-f]{64}$/, 'a fingerprint, so any digits can be in it');
  assert.doesNotMatch(JSON.stringify({ ...page, agreeKey: null }), /Pat|209|20900|50%|parent\d/);
  const card = { agree: true, agreeKey: page.agreeKey, dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value-1234567890' };
  await assert.rejects(link('complete', token, { ...card, agree: false }), { code: 'agree_needed' });
  await assert.rejects(link('complete', token, { ...card, agreeKey: 'old' }), { code: 'terms_changed' });
  assert.equal((await link('complete', token, card)).state, 'done');
  assert.equal((await link('open', token)).state, 'done');
  await assert.rejects(link('complete', token, card), { code: 'link_done' });
  assert.deepEqual(await link('open', 'a'.repeat(32)), { state: 'ended', message: 'This link has ended. Please ask the school for a new one.' });
  const view = (await staff('GET', `splits?memberId=${kid.member}`)).splits[0];
  assert.deepEqual(view.payers.map((payer: any) => payer.state), ['needs_method', 'ready']);
  assert.equal(view.payers[1].agreed.how, 'setup_link');
  await w.at('2027-01-01').run();
  assert.deepEqual(w.charges.map(charge => charge.cents), [10450]);
  assert.deepEqual((await paymentsOf(w, kid)).map(row => row.payer_guardian_id), [lee.id]);
});

test('a copied link ends the one before it, and a change of email ends them all', async () => {
  await december();
  const { kid, pat, lee } = await family();
  const { split } = await save(halves(kid, pat, lee));
  const token = async () => (await staff('POST', `splits/${split.id}/payers/2/link`)).url.split('#t=')[1];
  const [first, second] = [await token(), await token()];
  assert.deepEqual([(await link('open', first)).state, (await link('open', second)).state], ['ended', 'open']);
  await assert.rejects(staff('POST', `splits/${split.id}/payers/2/address`, { email: pat.email }), { code: 'email_in_use' });
  await assert.rejects(staff('POST', `splits/${split.id}/payers/2/address`, { email: 'lee.new@example.test' }, { actor: desk(['waunakee']) }), { status: 403 });
  assert.equal((await staff('POST', `splits/${split.id}/payers/2/address`, { email: 'lee.new@example.test' })).split.payers[1].email, 'lee.new@example.test');
  assert.equal((await link('open', second)).state, 'ended');
  const last = await token();
  w.at('2027-01-20');
  assert.equal((await link('open', last)).state, 'ended', 'after 14 days');
});

test('staff write down that a payer agreed in person, and take it back', async () => {
  await december();
  const { kid, pat, lee } = await family();
  await payerCard(w, kid.family, pat);
  const { split } = await save(halves(kid, pat, lee, { payers: [{ guardianId: pat.id }, { guardianId: lee.id, byHand: true }] }));
  assert.deepEqual(split.payers.map((payer: any) => payer.state), ['needs_agreement', 'by_hand']);
  const agreeKey = split.payers[0].agreeKey;
  await assert.rejects(staff('POST', `splits/${split.id}/payers/1/agreed`, { agreedOn: '2026-12-29', agreeKey }), { code: 'bad_date' });
  await assert.rejects(staff('POST', `splits/${split.id}/payers/2/agreed`, { agreedOn: '2026-12-28', agreeKey }), { code: 'pays_by_hand' });
  const after = (await staff('POST', `splits/${split.id}/payers/1/agreed`, { agreedOn: '2026-12-27', agreeKey })).split;
  assert.deepEqual([after.ready, after.payers[0].state, after.payers[0].agreed], [true, 'ready', { on: '2026-12-27', how: 'staff_in_person', firstChargeOn: '2027-01-01' }]);
  const row = await w.one('select recorded_by, wording from split_agreements');
  assert.equal(row.recorded_by, OWNER.email);
  assert.match(row.wording, /\$104\.50 each month, my 50% share of .*starting January 1, 2027/);
  assert.equal((await staff('POST', `splits/${split.id}/payers/1/agreed`, { agreed: false, reason: 'Asked us to stop' })).split.payers[0].state, 'needs_agreement');
  await w.at('2027-01-01').run();
  assert.equal(w.charges.length, 0);
});

test('agreed before the CRM collects: no charge until staff tell them the date', async () => {
  await december();
  await w.pool.query(`update merchant_accounts set tuition_billing_on = false where location_id = 'waunakee'`);
  const { kid, pat, lee } = await family();
  await payerCard(w, kid.family, pat);
  const { split } = await save(halves(kid, pat, lee));
  assert.equal((await staff('POST', `splits/${split.id}/payers/1/agreed`, { agreedOn: '2026-12-28', agreeKey: split.payers[0].agreeKey })).split.payers[0].state, 'needs_date');
  await w.pool.query(`update merchant_accounts set tuition_billing_on = true where location_id = 'waunakee'`);
  await assert.rejects(staff('POST', `splits/${split.id}/payers/1/date-told`, { firstChargeOn: '2027-02-01' }), { code: 'date_changed' });
  assert.equal((await staff('POST', `splits/${split.id}/payers/1/date-told`, { firstChargeOn: '2027-01-01' })).split.payers[0].state, 'ready');
});

test('the portal tick: a payer agrees to their own share, and never sees the other', async () => {
  await december();
  const { kid, pat, lee } = await family({ name: 'Avery' });
  await save(halves(kid, pat, lee, { share: { kind: 'percent', firstPercent: 60 } }));
  const page = await portal(pat, kid);
  assert.deepEqual(page.shares.map((share: any) => [share.students, share.priceCents, share.yourShareCents, share.yourPercent, share.every, share.nextOn, share.nextOnKnown, share.state]),
    [[['Avery'], 20900, 12540, 60, 'each month', '2027-01-01', true, 'needs_method']]);
  assert.doesNotMatch(JSON.stringify(page), new RegExp(`Lee|${lee.id}|${lee.email}`));
  const share = page.shares[0];
  assert.equal(share.otherShare, true, 'that there is another share');
  assert.doesNotMatch(JSON.stringify(page), /8360|83\.60|otherShareCents/, 'and never how much it is');
  await assert.rejects(portal(pat, kid, { id: share.id, agreeKey: share.agreeKey, agree: true }), { code: 'needs_method' });
  await assert.rejects(portal(lee, kid, { id: share.id, agreeKey: share.agreeKey, agree: true }), { code: 'terms_changed' });
  await payerCard(w, kid.family, pat);
  assert.deepEqual(await portal(pat, kid, { id: share.id, agreeKey: share.agreeKey, agree: true }), { agreed: { on: '2026-12-28' }, state: 'ready' });
  await w.at('2027-01-01').run();
  assert.equal(w.charges.length, 1);
  assert.deepEqual((await portal(lee, kid)).open.map((row: any) => [row.dueOn, row.dueCents, row.message]), [['2027-01-01', 8360, 'Please pay this at the front desk.']]);
  assert.deepEqual((await portal(pat, kid)).open, []);
});

test('changing the split keeps the bill that is open and starts with the next one', async () => {
  await w.reset();
  const kid = await splitKid(w, { hand: [2] });
  await w.run();
  const change = halves(kid, kid.pat, kid.lee, { payers: [{ guardianId: kid.pat.id }, { guardianId: kid.lee.id, byHand: true }], share: { kind: 'percent', firstPercent: 25 }, replacesId: kid.split });
  await assert.rejects(staff('POST', 'splits/preview', { ...change, startOn: '2027-01-01' }), { code: 'too_early' });
  const { preview, split } = await save(change);
  assert.equal(preview.startOn, '2027-02-01');
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map(row => row.amount_cents), [10450, 10450]);
  assert.equal((await w.one('select after_end from payment_splits where id = $1', [kid.split])).after_end, 'replaced');
  assert.equal(split.payers[0].state, 'needs_agreement', 'new amounts need a new yes');
  await w.at('2027-02-01').run();
  assert.deepEqual((await sharesOf(w, kid, '2027-02-01')).map(row => row.amount_cents), [5225, 15675]);
});

test('ending: nothing is billed until staff say who pays, and the other card is never used', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.run();
  assert.equal(w.charges.length, 2);
  assert.equal((await staff('POST', `splits/${kid.split}/end`)).endsOn, '2027-02-01');
  const { tasks } = await staff('GET', 'splits/tasks');
  assert.deepEqual(tasks.map((task: any) => [task.kind, task.splitId]), [['choose', kid.split]]);
  assert.deepEqual((await staff('GET', 'splits/tasks', {}, { actor: desk(['verona']) })).tasks, []);
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 2);
  const mine = (await w.one(`select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1`, [kid.pat.id])).id;
  const theirs = (await w.one(`select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1`, [kid.lee.id])).id;
  const choose = (body: Record<string, unknown>) => staff('POST', `splits/${kid.split}/choose`, body);
  await assert.rejects(choose({ guardianId: kid.pat.id, profileId: mine }), { code: 'agreement_needed' });
  await assert.rejects(choose({ guardianId: kid.pat.id, profileId: theirs, agreed: true, agreedOn: '2027-02-01' }), { code: 'method_not_found' });
  await assert.rejects(choose({ guardianId: kid.pat.id, profileId: mine, agreed: true, agreedOn: '2027-02-01' }), { code: 'preview_changed' });
  await chooseWho(kid.split, { guardianId: kid.pat.id, profileId: mine, agreed: true, agreedOn: '2027-02-01' });
  assert.deepEqual((await staff('GET', 'splits/tasks')).tasks, []);
  await w.at('2027-02-02').run();
  const last = w.charges.at(-1)!;
  assert.deepEqual([w.charges.length, last.profile, last.cents], [3, kid.pat.profile, 20900]);
});

test('ending: or the whole bill is paid by hand, or it is split again from the same day', async () => {
  await w.reset();
  const [hand, again] = [await splitKid(w), await splitKid(w)];
  await w.run();
  for (const kid of [hand, again]) await staff('POST', `splits/${kid.split}/end`);
  await chooseWho(hand.split, { byHand: true });
  const { preview } = await save(halves(again, again.pat, again.lee, { share: { kind: 'percent', firstPercent: 100 } }));
  assert.equal(preview.startOn, '2027-02-01');
  assert.deepEqual(preview.bills[0].shares.map((share: any) => share.amountCents), [20900]);
  assert.equal((await w.one('select after_end from payment_splits where id = $1', [again.split])).after_end, 'replaced');
  w.charges.length = 0;
  await w.at('2027-02-01').run();
  assert.equal(w.charges.length, 0);
  assert.deepEqual((await sharesOf(w, again, '2027-02-01')).map(row => [row.slot, row.amount_cents, row.reason]), [[1, 20900, 'share_not_agreed']]);
});

test('ending asks whose the other cards are, so one parent’s card cannot pay the whole bill by accident', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.card(kid.family, 'waunakee', '81999001');
  await staff('POST', `splits/${kid.split}/end`);
  const mine = (await w.one(`select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1`, [kid.pat.id])).id;
  const body = { guardianId: kid.pat.id, profileId: mine, agreed: true, agreedOn: '2027-01-01' };
  const refused: any = await staff('POST', `splits/${kid.split}/choose`, body).catch(err => err);
  assert.equal(refused.code, 'whose_card');
  await staff('POST', `splits/methods/${refused.details.methods[0].id}/owner`, { memberId: kid.member, guardianId: kid.lee.id });
  await chooseWho(kid.split, body);
  // Each card stays its owner's. None of them turns into the family's.
  const cards = await w.rows(`select o.guardian_id::text as owner, pp.family_id is null as private from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id where o.payment_profile_id = $1`, [mine]);
  assert.deepEqual(cards, [{ owner: kid.pat.id, private: true }]);
  const page = await staff('GET', `splits?memberId=${kid.member}`);
  assert.deepEqual(page.otherBills.bills.map((bill: any) => [bill.payerName, bill.methodLabel]), [['Pat Sample', `Visa ending ${kid.pat.profile.slice(-4)}`]]);
});

test('the unpaid list and a share by hand, once', async () => {
  await w.reset();
  const [kid, late] = [await splitKid(w, { hand: [2] }), await splitKid(w, { hand: [1, 2] })];
  await w.run();
  w.at('2027-01-10');
  const list = await staff('GET', 'splits/unpaid?location=waunakee');
  assert.deepEqual(list.shares.map((share: any) => share.leftCents), Array(3).fill(10450));
  assert.equal(list.leftCents, 31350);
  await assert.rejects(staff('GET', 'splits/unpaid?location=waunakee', {}, { actor: desk(['verona']) }), { status: 403 });
  const lee = (await sharesOf(w, kid, '2027-01-01'))[1].id;
  const cash = { method: 'cash', amountCents: 10450, paidOn: '2027-01-09', requestKey: 'share-hand-0000000001' };
  assert.equal((await staff('POST', `shares/${lee}/record`, cash, { env: { ...env, MANUAL_PAYMENTS_ENABLED: undefined } })).persisted, false);
  assert.equal((await paymentsOf(w, kid)).length, 1);
  // Cash and checks are for an owner only, on a share too.
  await assert.rejects(staff('POST', `shares/${lee}/record`, cash, { actor: desk(['waunakee']) }), { status: 403, code: 'owner_only_cash' });
  assert.equal((await paymentsOf(w, kid)).length, 1);
  await staff('POST', `shares/${lee}/record`, cash);
  assert.equal((await staff('POST', `shares/${lee}/record`, cash)).duplicate, true);
  assert.equal((await paymentsOf(w, kid)).length, 2);
  assert.equal((await w.item(kid, '2027-01-01')).status, 'settled');
  const [one] = await sharesOf(w, late, '2027-01-01');
  await assert.rejects(staff('POST', `shares/${one.id}/waive`, { note: 'Scholarship' }, { actor: desk(['waunakee']) }), { status: 403 });
  await assert.rejects(staff('POST', `shares/${one.id}/waive`, {}), { code: 'note_required' });
  await staff('POST', `shares/${one.id}/waive`, { note: 'Scholarship' });
  await assert.rejects(staff('POST', `shares/${one.id}/record`, cash, { actor: desk(['verona']) }), { status: 404 });
  assert.equal(chicagoToday(now()), '2027-01-10');
});

test('a payment with no payer waits, then goes on the share staff pick', async () => {
  await w.reset();
  const kid = await splitKid(w);
  await w.deskPaid(kid.family, '2026-12-31', 10450, { lines: [{ category: 'tuition', description: 'Tuition', amountCents: 10450, memberId: kid.member, membershipId: kid.membership }] });
  await w.run();
  assert.equal(w.charges.length, 0);
  const paymentRef = (await paymentsOf(w, kid))[0]?.ref || (await w.one('select payment_ref::text as ref from manual_payments')).ref;
  const body = { scheduleId: kid.schedule, dueOn: '2027-01-01', slot: 2, paymentRef };
  const placed = await staff('POST', 'splits/place-payment', body);
  assert.equal(placed.usedCents, 10450);
  const [pat, lee] = await sharesOf(w, kid, '2027-01-01');
  assert.deepEqual([pat.status, lee.status, lee.paid_cents], ['due', 'paid', 10450]);
  await assert.rejects(staff('POST', 'splits/place-payment', body), { status: 409 });
});

test('a link the school ends while the card is being saved says so, and the card is not kept as agreed', async () => {
  await december();
  const { kid, pat, lee } = await family();
  const { split } = await save(halves(kid, pat, lee));
  const token = String((await staff('POST', `splits/${split.id}/payers/1/link`)).url).split('#t=')[1];
  const open = await link('open', token);
  const vault = async () => {
    await staff('POST', `splits/${split.id}/payers/1/link`);
    return { customerProfileId: '95900', customerPaymentProfileId: '96900', mode: 'live' };
  };
  const answer = (await handlePublicSplitSetup({
    parts: ['v1', 'public', 'split-setup', 'complete'], body: { token, agree: true, agreeKey: open.agreeKey, methodType: 'card', opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'x'.repeat(40) } },
    pool: w.pool as any, env, clientIp: '10.1.0.1', now: now(), vault: vault as any,
    fetchProfile: (async () => ({ paymentMethods: [{ customerPaymentProfileId: '96900', type: 'card', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2099 }] })) as any,
    gatewayDeps: { fetch: (async () => new Response('{}')) as any } as any,
  })).body as any;
  assert.equal(answer.state, 'ended');
  assert.equal(await count('split_agreements'), 0);
});
