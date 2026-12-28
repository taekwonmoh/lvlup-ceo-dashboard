/** The split payment screens, run against the real API on a local database, and the two pages parents use. Invented families, no network. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test, { after, before, beforeEach } from 'node:test';
import vm from 'node:vm';
import { chicagoToday } from '../src/dates.ts';
import { makeWorld, type World } from './billing-world.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { addGuardian, agreeWhole, splitKid, splitsOn } from './split-world.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_ui_test');
  // With a public key on file the card form never asks the card company for one.
  await w.pool.query(`update merchant_accounts set client_key = 'public-client-key'`); });
after(async () => { await w.pool.end(); });

const today = chicagoToday(new Date());
const plus = (days: number) => new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
const flat = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const ON = { MANUAL_PAYMENTS_ENABLED: '1', CARD_ON_FILE_ENABLED: '1' };
/** The server's answer the way the Worker sends it, errors too. */
async function api(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = ON): Promise<Reply> {
  try { return await w.call(who, method, path, body, env); } catch (error: any) {
    return { status: error.status || 500, body: { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } } };
  }
}
type Sent = { method: string; path: string; body: any };
/** The live desk with the real API behind it. `over` answers a path instead of the server. */
async function desk(hash = '', opts: { who?: string; env?: Record<string, string>; over?: (path: string, body: any, method: string) => Reply | undefined } = {}) {
  const sent: Sent[] = [];
  let waiting = 0;
  const page = bootDesk(hash, async (path, body, method, query) => {
    if (method !== 'GET') sent.push({ method: method!, path, body });
    const said = query && String(query) ? '?' + query : '';
    waiting += 1;
    try { return opts.over?.(path, body, method!) || await api(opts.who || w.login(), method!, path + said, body, opts.env || ON); } finally { waiting -= 1; }
  });
  /** Until every answer is in and nothing asked for more. */
  const settle = async () => { for (let calm = 0; calm < 20; calm += 1) { if (waiting) calm = 0; await new Promise(resolve => setImmediate(resolve)); } };
  await settle();
  return {
    ...page, sent, settle, text: () => flat(page.html()),
    async tap(act: string, attrs: Record<string, string> = {}, checked?: boolean) { page.click(act, attrs, checked); await settle(); },
    async open(member: string) { page.click('open', { 'data-id': member }); await settle(); },
    posts: (part: string) => sent.filter(row => row.path.includes(part)),
  };
}
const section = (html: string) => html.match(/<section class="sp-section"><h2>Split payments<\/h2>[\s\S]*?<\/section>/)?.[0] || '';
const attr = (html: string, act: string, name: string, nth = 0) => [...html.matchAll(new RegExp(`data-act="${act}"[^>]*`, 'g'))][nth]?.[0].match(new RegExp(`${name}="([^"]*)"`))?.[1] || '';

/** A family the CRM bills, with a bill ten days from now. */
async function fresh(over: Parameters<World['kid']>[0] = {}) {
  const kid = await w.kid({ name: 'Ana', cents: 20900, dueOn: plus(10), ...over });
  const pat = (await w.one(`select g.id::text as id from guardians g join guardian_families f on f.guardian_id = g.id where f.family_id = $1`, [kid.family])).id as string;
  return { kid, pat };
}
beforeEach(async () => {
  await w.reset();
  await splitsOn(w);
  for (const school of ['waunakee', 'eastmad']) await w.startOn(school, plus(-20));
  await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, amount_cents, status, kind) values ('waunakee', 'gd-new', 'ref-new-' || gen_random_uuid(), $1::date, 4200, 'paid', 'tuition')`, [plus(-1)]);
});

test('a family that pays together only gets an offer to split, and staff without billing get nothing', async () => {
  const { kid } = await fresh();
  const page = await desk();
  await page.open(kid.member);
  assert.match(flat(section(page.html())), /Two people can each pay part of the tuition.*Set up split payments/);
  assert.doesNotMatch(page.html(), /Who paid\?|Whose is it\?|pm-owner/);
  const coach = await desk('', { who: w.login({ role: 'staff', platformRole: 'coach', locationIds: ['waunakee'], canFinance: false, email: 'coach@example.test' }) });
  await coach.open(kid.member);
  assert.equal(section(coach.html()), '');
});

test('staff split a family in four steps, see the next bill first, and nobody is emailed by saving', async () => {
  const { kid, pat } = await fresh();
  await w.kid({ name: 'Bo', family: kid.family, dueOn: plus(10), card: false });
  await w.pool.query(`update guardians set secondary_email = 'lee@example.test' where id = $1`, [pat]);
  const page = await desk();
  await page.open(kid.member);
  await page.tap('sp-setup', { 'data-member': kid.member });
  assert.match(page.text(), /Step 1 of 4.*All students: Ana Sample and Bo Sample.*Use lee@example\.test as the second payer/);
  await page.tap('sp-person', { 'data-from': attr(page.html(), 'sp-person', 'data-from') });
  assert.match(page.text(), /It does not change who can pick up a student/);
  page.fields['sp-new-first'] = 'Lee<img src=x>';
  page.fields['sp-new-last'] = 'Sample';
  await page.tap('sp-person-save');
  assert.doesNotMatch(page.html(), /<img src=x>/);
  // Said on the sheet, above its buttons. A message that floats lies on top of Next on a phone.
  assert.match(page.html(), /role="status">Lee[^<]* Sample is on the family now\.<\/p>.*data-act="sp-to-how"/s);
  assert.doesNotMatch(page.html(), /toast-float/);
  const lee = (await w.one(`select g.id::text as id from guardians g where email = 'lee@example.test'`)).id as string;
  assert.equal((await w.one(`select secondary_email from guardians where id = $1`, [pat])).secondary_email, null, 'the address moved off the first parent');
  page.fields['sp-payer1'] = pat;
  page.fields['sp-payer2'] = lee;
  await page.tap('sp-to-how');
  assert.match(page.text(), /Step 2 of 4/);
  assert.match(page.html(), /id="sp-percent"[^>]*value="50"/, 'half each is already chosen');
  await page.tap('sp-to-preview');
  assert.match(page.text(), /Choose who pays for the other students/);
  page.fields['sp-other'] = pat;
  await page.tap('sp-to-preview');
  assert.match(page.text(), /This is what happens to the very next bill\..*\$209\.00.*\$104\.50 will NOT be charged.*\$104\.50 will NOT be charged.*Saving charges nothing and emails nobody/);
  assert.equal((await w.rows('select id from payment_splits')).length, 0);
  await page.tap('sp-save');
  assert.match(page.text(), /The split is saved\. Nobody has been emailed yet\..*Nothing is sent until you press Send/);
  const saved = page.posts('/v1/billing/splits').filter(row => row.path.endsWith('/splits'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].body.share.firstPercent, 50);
  assert.ok(saved[0].body.previewKey);
  assert.equal(page.posts('/emails/send').length, 0);
  assert.match(page.text(), /Your share of Ana's tuition at LVLUP Martial Arts Waunakee.*your share is 50%, \$104\.50 each month/);
  assert.match(page.text(), /Sending email is turned off, so these cannot go out from here/);
  assert.doesNotMatch(page.text(), /Send to both parents/, 'no button that cannot work');
  await page.tap('sp-close');
  assert.match(flat(section(page.html())), /Not ready yet.*Pat Sample.*50% · \$104\.50 each month.*Not emailed/);
  assert.match(flat(section(page.html())), /Whose is it\? .*Visa ending/, 'the old card has no owner yet');
  assert.equal(w.charges.length, 0);
});

test('staff can give both parents a last day to agree, and the profile shows who still has time', async () => {
  const { kid, pat } = await fresh();
  const lee = await addGuardian(w, kid.family, 'Lee');
  const page = await desk();
  await page.open(kid.member);
  await page.tap('sp-setup', { 'data-member': kid.member });
  page.fields['sp-payer1'] = pat;
  page.fields['sp-payer2'] = lee.id;
  await page.tap('sp-to-how');
  assert.match(page.text(), /Last day to agree \(you can leave this empty\)/);
  page.fields['sp-by'] = plus(40);
  await page.tap('sp-to-preview');
  assert.match(page.text(), /Step 2 of 4.*The last day to agree has to be from .* or empty\./, 'back to the field, with the days that work');
  page.fields['sp-by'] = plus(17);
  await page.tap('sp-to-preview');
  assert.match(page.text(), /Pat has until .* to add a card or bank account and agree\. Pat's \$104\.50 is then charged the next morning, but not before .*\. Nobody else is charged for it\./);
  assert.doesNotMatch(page.text(), /will NOT be charged/);
  await page.tap('sp-save');
  assert.equal(page.posts('/v1/billing/splits').at(-1)!.body.chargeBy, plus(17));
  assert.match(page.text(), /Please add your card or bank account by /);
  await page.tap('sp-close');
  assert.match(flat(section(page.html())), /Both payers have until .* to agree to the first bill\. Each one’s share is charged the morning after they agree/);
  // The bill date comes, and neither has agreed. It is on the family's page with the day, and it is not late.
  await w.pool.query(`update imported_billing_schedules set crm_next_bill_on = $2::date, gymdesk_next_bill_on = $2::date where id = $1`, [kid.schedule, plus(-2)]);
  await w.pool.query(`update payment_splits set start_on = $1::date, charge_by = $2::date`, [plus(-2), plus(5)]);
  await w.at(today).run();
  const later = await desk();
  await later.open(kid.member);
  assert.match(flat(section(later.html())), /Pat Sample owes \$104\.50 Has until .*This payer still has time to add a card or bank account and agree/);
  assert.doesNotMatch(flat(section(later.html())), /days? late/);
  assert.equal(w.charges.length, 0);
});

test('the email step says sent only for what was sent, and lets staff fix an address or copy a link', async () => {
  const kid = await splitKid(w, { name: 'Gia', cents: 20900, dueOn: plus(10), startOn: plus(-5), notAgreed: [1, 2], noCard: [2] });
  await w.pool.query(`update guardians set email = 'lee.missing@placeholder.invalid' where id = $1`, [kid.lee.id]);
  let fail = true;
  const page = await desk('', { over: (path, body, method) => {
    if (method === 'GET' && /\/emails$/.test(path)) return { status: 200, body: { emailOn: true, emails: [
      { slot: 1, name: 'Pat Sample', to: 'pat@example.test', subject: 'Your share', text: 'Hi Pat', emailKey: 'k1', canSend: true, why: null },
      fail ? { slot: 2, name: 'Lee Sample', to: null, subject: 'Your share', text: 'Hi Lee', emailKey: null, canSend: false, why: 'No email on file.' }
        : { slot: 2, name: 'Lee Sample', to: 'lee@example.test', subject: 'Your share', text: 'Hi Lee', emailKey: 'k2', canSend: true, why: null },
    ] } };
    if (/\/emails\/send$/.test(path)) return { status: 200, body: { results: body.send.map((row: any) => (row.slot === 1 ? { slot: 1, name: 'Pat Sample', sent: true, message: 'Sent to pat@example.test.' } : { slot: 2, name: 'Lee Sample', sent: false, message: 'Could not send. The email service did not answer.' })) } };
    return undefined;
  } });
  await page.open(kid.member);
  const on = { 'data-member': kid.member, 'data-id': kid.split };
  await page.tap('sp-emails', on);
  assert.match(page.text(), /Lee Sample No email on file.*Add an email/);
  assert.doesNotMatch(page.text(), /Send to both parents/);
  await page.tap('sp-address', { ...on, 'data-slot': '2' });
  page.fields['sp-email'] = 'lee@example.test';
  fail = false;
  await page.tap('sp-address-save');
  assert.equal(page.posts('/address')[0].body.email, 'lee@example.test');
  assert.equal((await w.one('select email from guardians where id = $1', [kid.lee.id])).email, 'lee@example.test');
  await page.tap('sp-send', { 'data-slot': 'both' });
  const send = page.posts('/emails/send');
  assert.equal(send.length, 1);
  assert.deepEqual(send[0].body.send.map((row: any) => row.slot), [1, 2]);
  assert.match(send[0].body.requestKey, /^[A-Za-z0-9:_-]{8,80}$/);
  assert.match(page.html(), /class="sp-sent" role="status">Sent to pat@example\.test\./);
  assert.match(page.html(), /class="note" role="status">Could not send\. The email service did not answer\./);
  await page.tap('sp-link', { ...on, 'data-slot': '2' });
  const url = page.html().match(/https:\/\/staff\.lvlupma\.com\/crm\/preview\/split-setup\.html#t=[A-Za-z0-9_-]{32}/);
  assert.ok(url, 'the link is on the page to copy');
  assert.match(page.text(), /Any earlier link for Lee has stopped working/);
});

test('agreed in person needs the tick and a day, and is saved with who wrote it down', async () => {
  const kid = await splitKid(w, { name: 'Gia', cents: 20900, dueOn: plus(10), startOn: plus(-5), notAgreed: [1] });
  const page = await desk();
  await page.open(kid.member);
  assert.match(flat(section(page.html())), /Pat Sample Has not agreed yet/);
  await page.tap('sp-agreed', { 'data-member': kid.member, 'data-id': kid.split, 'data-slot': '1' });
  assert.match(page.text(), /Read this to Pat first: I agree that LVLUP Martial Arts Waunakee may charge/);
  await page.tap('sp-yes');
  assert.equal(page.posts('/agreed').length, 0, 'no tick, nothing saved');
  await page.tap('sp-tick', {}, true);
  await page.tap('sp-yes');
  assert.equal(page.posts('/agreed')[0].body.agreedOn, today);
  assert.match(flat(section(page.html())), /Pat Sample Ready .*Agreed on [^,]+, \d{4}, in person, written down by staff/);
  const saved = await w.one('select how, recorded_by from split_agreements where split_id = $1 and slot = 1', [kid.split]);
  assert.deepEqual(saved, { how: 'staff_in_person', recorded_by: 'owner@example.test' });
});

/** Pat's half went through ten days ago and Lee's did not. */
async function halfPaid(over: Parameters<typeof splitKid>[1] = {}) {
  const kid = await splitKid(w, { name: 'Dale', cents: 20900, dueOn: plus(-10), startOn: plus(-15), ...over });
  await w.pool.query(`update split_agreements set first_charge_on = $2::date where split_id = $1`, [kid.split, plus(-10)]);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.at(plus(-10)).run();
  return kid;
}

test('an unpaid share is on the list with who paid what, once, and cash is recorded on that share only', async () => {
  const kid = await halfPaid();
  const page = await desk('#failed-payments');
  assert.match(page.text(), /Split bills not fully paid \(1\).*Lee Sample owes \$104\.50 10 days late.*Half paid\. Pat paid \$104\.50\./);
  assert.match(page.text(), /No other failed payments/, 'the share is not listed twice');
  const share = attr(page.html(), 'su-record', 'data-id');
  await page.tap('su-record', { 'data-id': share });
  assert.match(page.text(), /It charges nobody, and it counts only for Lee’s share/);
  page.fields['su-amount'] = '40.00';
  await page.tap('su-go');
  const record = page.posts('/record')[0];
  assert.equal(record.path, `/v1/billing/shares/${share}/record`);
  assert.deepEqual([record.body.amountCents, record.body.method, record.body.paidOn], [4000, 'cash', today]);
  delete page.fields['su-amount'];
  assert.match(page.text(), /Lee Sample owes \$64\.50/);
  const paid = await w.rows(`select payer_guardian_id::text as who, total_cents from manual_payments where membership_id = $1 order by recorded_at`, [kid.membership]);
  assert.deepEqual(paid.map(row => row.who), [kid.pat.id, kid.lee.id]);
  assert.equal(w.charges.filter(row => row.profile === kid.pat.profile).length, 1, 'Pat was charged once and never for Lee');
});

test('with recording turned off the list says so and has no button for it', async () => {
  await halfPaid();
  const page = await desk('#failed-payments', { env: { CARD_ON_FILE_ENABLED: '1' } });
  assert.match(page.text(), /Recording cash and checks is turned off/);
  assert.doesNotMatch(page.html(), /data-act="su-record"/);
});

test('front desk cannot charge a share or say it is not owed', async () => {
  await halfPaid();
  const who = w.login({ role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], canFinance: false, platformRole: 'front_desk', access: { billing: true, pos: true } });
  const page = await desk('#failed-payments', { who });
  // Cash and checks are for an owner only, on a share too.
  assert.match(page.text(), /Lee Sample owes.*/);
  assert.match(page.text(), /Only an owner records cash or a check\./);
  assert.doesNotMatch(page.html(), /data-act="su-record"/);
  assert.doesNotMatch(page.html(), /data-act="su-(?:charge|waive)"/);
  const other = await desk('#failed-payments', { who: w.login({ role: 'staff', email: 'v@example.test', locationIds: ['verona'], canFinance: false, platformRole: 'front_desk', access: { billing: true, pos: true } }) });
  assert.doesNotMatch(other.text(), /Lee Sample/);
});

test('a split that ended is a task until staff choose who pays', async () => {
  const kid = await splitKid(w, { name: 'Dev', cents: 20900, dueOn: plus(10), startOn: plus(-30) });
  await w.pool.query(`update payment_splits set ends_on = $2::date where id = $1`, [kid.split, plus(-2)]);
  const page = await desk('#failed-payments');
  assert.match(page.text(), /Choose who pays \(1\).*Split payments ended for Dev Sample\. Nothing is billed until you choose who pays\./);
  await page.open(kid.member);
  assert.match(flat(section(page.html())), /Nothing is billed until you choose who pays\. .*Pat pays all of it Lee pays all of it Split it again Back to one family bill/);
  const body = (await api(w.login(), 'GET', '/v1/desk/today?locationId=waunakee')).body as any;
  assert.equal(body.splitChoices, 1);
  assert.equal(body.splitShares, undefined);
});

test('back to one family bill shows every next charge before it is saved, and the sibling stays with who pays', async () => {
  const kid = await splitKid(w, { name: 'Dev', cents: 20900, dueOn: plus(10), startOn: plus(-30), otherBills: 1 });
  const max = await w.kid({ name: 'Max', family: kid.family, cents: 15000, dueOn: plus(10), card: false });
  await agreeWhole(w, kid, kid.pat, max);
  const page = await desk();
  await page.open(kid.member);
  assert.match(flat(section(page.html())), /Bills that are not split Pat Sample is set to pay it\. ✓ Max's .* bill is not split\. Pat Sample pays all \$150\.00\. It will be charged to Visa ending/);
  await page.tap('sp-end', { 'data-member': kid.member, 'data-id': kid.split });
  await page.tap('sp-yes');
  assert.match(page.text(), /Not billed until you choose who pays/);
  await page.tap('sp-choose', { 'data-member': kid.member, 'data-id': kid.split });
  await page.tap('sp-one', { 'data-value': kid.lee.id });
  page.fields['sp-card'] = (await w.one('select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1', [kid.lee.id])).id;
  await page.tap('sp-tick', {}, true);
  await page.tap('sp-yes');
  assert.equal(page.posts('/choose').filter(row => row.path.endsWith('/choose')).length, 0, 'only looked at so far');
  assert.match(page.text(), /What happens next.*Dev's .*Lee Sample pays all \$209\.00.*Max's .*Pat Sample pays all \$150\.00/);
  await page.tap('sp-yes');
  const [saved] = page.posts('/choose').filter(row => row.path.endsWith('/choose'));
  assert.ok(saved.body.previewKey);
  assert.match(page.text(), /Saved\. One person pays the whole bill/);
  assert.doesNotMatch(page.text(), /Not billed until you choose who pays/);
});

test('after one person was chosen, the panel says who, and Change who pays really changes it', async () => {
  const kid = await splitKid(w, { name: 'Dev', cents: 20900, dueOn: plus(10), startOn: plus(-30) });
  const card = async (who: { id: string }) => (await w.one('select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1', [who.id])).id as string;
  const page = await desk();
  const on = { 'data-member': kid.member, 'data-id': kid.split };
  await page.open(kid.member);
  await page.tap('sp-end', on);
  await page.tap('sp-yes');
  const pick = async (who: { id: string }) => {
    await page.tap('sp-choose', on);
    await page.tap('sp-one', { 'data-value': who.id });
    page.fields['sp-card'] = await card(who);
    await page.tap('sp-tick', {}, true);
    await page.tap('sp-yes');
  };
  await pick(kid.lee);
  await page.tap('sp-yes');
  const shown = () => flat(section(page.html()));
  assert.match(shown(), /Lee Sample pays the whole bill Only Lee’s own card or bank account is used\. ✓ Dev's .* Lee Sample pays all \$209\.00\. It will be charged to Visa ending \d{4} on .* Change who pays/);
  assert.doesNotMatch(shown(), /Nobody has been chosen|pays these|is set to pay/);
  await page.tap('sp-choose', on);
  assert.match(page.text(), /Change who pays Now Lee Sample pays the whole bill\. This is for the next bill on\./);
  await page.tap('sp-close');
  await pick(kid.pat);
  assert.match(page.text(), /What happens next ✓ Dev's .* Pat Sample pays all \$209\.00/);
  assert.match(shown(), /Lee Sample pays the whole bill/, 'only looked at so far');
  await page.tap('sp-yes');
  assert.deepEqual(page.posts('/choose').filter(row => row.path.endsWith('/choose')).map(row => row.body.change), [undefined, true]);
  assert.match(shown(), /Pat Sample pays the whole bill/);
  assert.equal((await w.one('select whole_bill_guardian_id::text as id from payment_splits where id = $1', [kid.split])).id, kid.pat.id);
  // By hand, and then nobody's card is named.
  await page.tap('sp-choose', on);
  await page.tap('sp-one', { 'data-value': 'hand' });
  await page.tap('sp-yes');
  await page.tap('sp-yes');
  assert.match(shown(), /Paid by hand The CRM charges nobody for this\. .* Change who pays/);
});

test('money that may already be for a share is asked about, and Charge waits for the answer', async () => {
  const kid = await halfPaid();
  const card = await w.deskPaid(kid.family, plus(-1), 10450, { memberId: kid.member, payerGuardianId: kid.lee.id });
  const page = await desk('#failed-payments');
  assert.match(page.text(), /Lee Sample paid \$104\.50 .*Is it for this bill\? Yes\. Put it on this bill/);
  assert.doesNotMatch(page.text(), /Charge \$104\.50 now/);
  const id = attr(page.html(), 'su-place', 'data-id');
  assert.match(page.text(), /It is not for this bill\. Charge \$104\.50/);
  await page.tap('su-charge', { 'data-id': id });
  await page.tap('su-go');
  assert.match(page.text(), /Tick the box first, or go back/);
  assert.equal(page.posts('/charge').length, 0);
  await page.tap('su-close');
  await page.tap('su-place', { 'data-id': id, 'data-nth': '0' });
  assert.deepEqual(page.posts('place-payment').map(row => row.body), [{ paymentRef: card.paymentRef, shareId: id }]);
  assert.doesNotMatch(page.text(), /Lee Sample owes/);
});

test('two emails on one record are both shown, and an address on two records can be moved', async () => {
  const { kid, pat } = await fresh();
  await w.pool.query(`update guardians set secondary_email = 'pat.work@example.test', email_2 = 'lee.home@example.test' where id = $1`, [pat]);
  const page = await desk();
  await page.open(kid.member);
  await page.tap('sp-setup', { 'data-member': kid.member });
  await page.tap('sp-person', { 'data-from': pat });
  assert.match(page.text(), /Which email is theirs\? pat\.work@example\.test lee\.home@example\.test The other one stays with Pat/);
  Object.assign(page.fields, { 'sp-new-first': 'Lee', 'sp-new-last': '' });
  await page.tap('sp-person-save');
  assert.match(page.text(), /Choose which email is theirs/);
  await page.tap('sp-which', { 'data-value': 'lee.home@example.test' });
  await page.tap('sp-person-save');
  assert.match(page.text(), /Type the first and last name/);
  assert.equal(page.posts('/payer').length, 0);
  page.fields['sp-new-last'] = 'Oak';
  await page.tap('sp-person-save');
  assert.equal(page.posts('/payer')[0].body.email, 'lee.home@example.test');
  const lee = (await w.one(`select id::text as id from guardians where email = 'lee.home@example.test'`)).id as string;
  // The first parent's record has the address again.
  await w.pool.query(`update guardians set email_2 = 'lee.home@example.test' where id = $1`, [pat]);
  Object.assign(page.fields, { 'sp-payer1': pat, 'sp-payer2': lee });
  await page.tap('sp-to-how');
  await page.tap('sp-to-preview');
  assert.match(page.text(), /lee\.home@example\.test is also on Pat’s record.*Take it off Pat\. It is Lee’s\./);
  await page.tap('sp-move');
  assert.match(page.text(), /This is what happens to the very next bill/);
  assert.equal((await w.one('select email_2 from guardians where id = $1', [pat])).email_2, null);
});

test('Today counts an unpaid share once, and says it is a share', async () => {
  await halfPaid();
  const body = (await api(w.login(), 'GET', '/v1/desk/today?locationId=waunakee')).body as any;
  assert.deepEqual([body.failedPayments, body.splitShares], [1, 1]);
  const page = await desk('#today');
  assert.match(page.text(), /1 share of a split bill is not paid/);
  assert.doesNotMatch(page.text(), /1 family has a card that did not go through/);
});

test('View as family asks which parent first, and sends only that one', async () => {
  const kid = await splitKid(w, { name: 'Finn', dueOn: plus(10), startOn: plus(-5) });
  let went = '';
  let tabs = 0;
  const page = await desk('', { over: (path, body) => (path === '/v1/desk/view-as' && body.guardianId ? { status: 201, body: { url: 'https://lvlupma.com/members#viewas=va_x', viewing: 'Lee Sample', canSignIn: true } } : undefined) });
  (page.context as any).open = () => { tabs += 1; return { document: { body: {} }, location: { replace: (url: string) => { went = url; } }, close() {} }; };
  // From the member list nothing is known yet, so the server is asked and answers with the two names.
  await page.tap('view-as', { 'data-id': kid.member });
  assert.match(page.text(), /View as who\?.*View as Pat Sample View as Lee Sample/);
  assert.equal(went, '');
  await page.tap('view-as-pick', { 'data-person': kid.lee.id });
  assert.equal(went, 'https://lvlupma.com/members#viewas=va_x');
  assert.deepEqual(page.posts('view-as').at(-1)!.body, { memberId: kid.member, guardianId: kid.lee.id });
  // From the profile the two are known, so no tab is opened for nothing.
  await page.open(kid.member);
  const before = tabs;
  await page.tap('view-as', { 'data-id': kid.member });
  assert.equal(tabs, before);
  assert.match(page.text(), /View as Pat Sample/);
});

test('cash for a family with two payers has to say who paid, on the profile and at the register', async () => {
  const kid = await splitKid(w, { name: 'Finn', dueOn: plus(10), startOn: plus(-5) });
  const whole = await fresh();
  const line = (memberId: string, more: object = {}) => ({ memberId, locationId: 'waunakee', method: 'cash', paidOn: today, lineItems: [{ kind: 'category', category: 'events', description: 'Events', amountCents: 5000, qty: 1 }], ...more });
  const owner = w.login();
  const asked = await api(owner, 'POST', '/v1/pos/manual-payment', line(kid.member));
  assert.equal(asked.status, 409);
  assert.deepEqual((asked.body as any).error.details.choices, [{ guardianId: kid.pat.id, name: 'Pat Sample' }, { guardianId: kid.lee.id, name: 'Lee Sample' }]);
  assert.equal((await w.rows('select 1 from manual_payments')).length, 0);
  assert.equal(((await api(owner, 'POST', '/v1/pos/manual-payment', line(whole.kid.member))).body as any).persisted, true, 'a family with one bill is not asked');
  assert.equal(((await api(owner, 'POST', '/v1/pos/manual-payment', line(kid.member, { payerGuardianId: 'unknown' }))).body as any).persisted, true);

  const page = await desk();
  await page.open(kid.member);
  assert.match(page.text(), /Who paid\? Choose one Pat Sample Lee Sample Both, half each I do not know/);
  const field = (name: string, value: string) => page.type('mp-field', { 'data-key': kid.member, 'data-field': name }, value);
  // The harness has no card to clean up after typing.
  try { field('amount', '25.01'); } catch { /* closest() is null here */ }
  try { field('category', 'events'); } catch { /* same */ }
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /Choose who paid\./);
  try { field('payer', 'both'); } catch { /* same */ }
  await page.tap('mp-record', { 'data-key': kid.member });
  const rows = await w.rows(`select payer_guardian_id::text as who, total_cents from manual_payments where member_id = $1 and payer_guardian_id is not null order by total_cents desc`, [kid.member]);
  assert.deepEqual(rows, [{ who: kid.pat.id, total_cents: 1251 }, { who: kid.lee.id, total_cents: 1250 }], 'the odd cent is the first payer’s');
  assert.match(page.text(), /\$12\.51 is recorded for Pat Sample\. \$12\.50 for Lee Sample is recorded too\./);

  // Pat pays more than Pat's share of the tuition. Staff say what it is for before it is saved.
  const put = (name: string, value: string) => { try { field(name, value); } catch { /* same */ } };
  for (const [name, value] of [['category', 'tuition'], ['once', 'month'], ['amount', '209'], ['payer', kid.pat.id]] as const) put(name, value);
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /What does it pay for\? Pat’s share of one bill is \$104\.50, and the whole bill is \$209\.00\./);
  assert.match(page.text(), /This is more than one parent’s share\. Choose what it pays for\. Nothing was recorded\./);
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /Choose what it pays for: the whole bill, or one parent’s share\./);
  assert.equal((await w.rows(`select 1 from manual_payments where kind = 'tuition'`)).length, 0);
  put('covers', 'both');
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.deepEqual(await w.rows(`select total_cents, split_covers, payer_guardian_id::text as who from manual_payments where kind = 'tuition'`), [{ total_cents: 20900, split_covers: 'both', who: kid.pat.id }]);
  assert.doesNotMatch(page.text(), /What does it pay for\?/);
});

test('when one parent paid about the whole bill, staff answer that before the other card is charged', async () => {
  const kid = await splitKid(w, { name: 'Finn', dueOn: today, startOn: plus(-5) });
  await w.pool.query(`update split_agreements set first_charge_on = $2::date where split_id = $1`, [kid.split, plus(-5)]);
  await w.deskPaid(kid.family, today, 20900, { memberId: kid.member, payerGuardianId: kid.pat.id });
  await w.at(today).run();
  assert.deepEqual(w.charges, []);
  const page = await desk();
  await page.open(kid.member);
  assert.match(page.text(), /Lee Sample owes \$104\.50/);
  assert.match(page.text(), /Pat Sample paid \$209\.00 card on .*Did it pay the whole bill, or only Pat Sample's own share, this month and later\? It paid the whole bill\. Put it on this share too/);
  assert.match(page.text(), /It is not for this share\. Charge \$104\.50/);
  const lee = (await w.one(`select id::text as id from recurring_billing_shares where guardian_id = $1`, [kid.lee.id])).id;
  await page.tap('su-place', { 'data-id': lee, 'data-nth': '0' });
  assert.deepEqual((await w.rows(`select status from recurring_billing_shares`)).map(row => row.status), ['paid', 'paid']);
  assert.deepEqual(w.charges, []);
});

test('the payment form asks if cash is for the other parent’s share, when this parent’s own is paid', async () => {
  const kid = await splitKid(w, { name: 'Finn', dueOn: today, startOn: plus(-5) });
  await w.pool.query(`update split_agreements set first_charge_on = $2::date where split_id = $1`, [kid.split, plus(-5)]);
  w.answers.set(kid.lee.profile, ['decline']);
  await w.at(today).run();
  const shares = () => w.rows(`select status, paid_cents from recurring_billing_shares order by slot`);
  assert.deepEqual((await shares()).map(row => row.status), ['paid', 'declined']);
  const charged = w.charges.length;
  const page = await desk();
  await page.open(kid.member);
  const put = (name: string, value: string) => { try { page.type('mp-field', { 'data-key': kid.member, 'data-field': name }, value); } catch { /* the harness has no card to clean up */ } };
  const fill = (rows: ReadonlyArray<readonly [string, string]>) => rows.forEach(([name, value]) => put(name, value));
  fill([['category', 'tuition'], ['once', 'month'], ['amount', '209'], ['payer', 'both']]);
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /One parent already paid their share of the .* bill\. Record one payment for each parent\. Nothing was recorded\./);
  fill([['amount', '104.50'], ['payer', kid.pat.id]]);
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /Is this for the other parent’s share\? Pat’s share of the .* bill is paid\. The other parent still owes \$104\.50\. Yes\. Put it on the other parent’s share\. Their card is not charged for what it pays\. No, it is only for Pat’s own next months\./);
  await page.tap('mp-record', { 'data-key': kid.member });
  assert.match(page.text(), /Say if this is for the other parent’s share\./);
  assert.equal((await w.rows(`select 1 from manual_payments where method = 'cash'`)).length, 0);
  put('covers', 'both');
  await page.tap('mp-record', { 'data-key': kid.member });
  // Pat's card paid the same amount today, so staff are also asked if it is that one.
  assert.match(page.text(), /It’s a different payment, record it/);
  await page.tap('mp-confirm', { 'data-key': kid.member });
  assert.deepEqual((await shares()).map(row => [row.status, row.paid_cents]), [['paid', 10450], ['paid', 10450]]);
  assert.equal(w.charges.length, charged, 'no card was charged for it');
  assert.doesNotMatch(page.text(), /Is this for the other parent’s share/);
});

test('saved methods and transactions name the payer, and a new card needs an owner', async () => {
  const kid = await halfPaid();
  const list = (await api(w.login(), 'GET', `/v1/payment-methods?memberId=${kid.member}`)).body as any;
  assert.deepEqual(list.payers.map((row: any) => row.name), ['Pat Sample', 'Lee Sample']);
  const whole = await fresh();
  assert.equal('payers' in ((await api(w.login(), 'GET', `/v1/payment-methods?memberId=${whole.kid.member}`)).body as any), false);
  const page = await desk();
  await page.open(kid.member);
  assert.match(page.html(), /class="wallet-what"><strong>Visa ending \d{4}<\/strong><span class="badge">(?:Pat|Lee) Sample</);
  assert.match(page.text(), /paid by Pat Sample/);
  await page.tap('pm-add', { 'data-id': kid.member });
  assert.match(page.text(), /Whose is it\? Choose Pat Sample Lee Sample/);
});

test('the billing run shows each share, and a part paid bill in a past run', async () => {
  const kid = await splitKid(w, { name: 'Finn', cents: 20900, percent: 60, dueOn: today, startOn: plus(-5), noCard: [2] });
  await w.pool.query(`update split_agreements set first_charge_on = $2::date where split_id = $1`, [kid.split, plus(-5)]);
  const old = await halfPaid();
  const page = await desk('#billing-run');
  await page.tap('br-day');
  await page.tap('br-fold', { 'data-id': 'who' });
  assert.match(page.text(), /Pat Sample: \$125\.40 · Visa ending \d{4}.*Lee Sample: \$83\.60 is not charged\./);
  await page.tap('br-fold', { 'data-id': 'runs' });
  assert.match(page.text(), /1 split bill part paid · 1 declined/);
  const run = (await w.one('select id::text as id from recurring_billing_runs')).id as string;
  await page.tap('br-fold', { 'data-id': 'run:' + run });
  assert.match(page.text(), /Dale Sample.*Pat Sample: Charged, \$104\.50 Lee Sample: Declined, \$104\.50/);
  assert.ok(old);
});

test('a payment with no payer is put on one share from the billing run', async () => {
  const kid = await splitKid(w, { name: 'Finn', cents: 20900, dueOn: today, startOn: plus(-5) });
  await w.deskPaid(kid.family, plus(-1), 10450, { lines: [{ category: 'tuition', description: 'Tuition', amountCents: 10450, memberId: kid.member, membershipId: kid.membership }] });
  const page = await desk('#billing-run');
  await page.tap('br-day');
  const ask = [...page.html().matchAll(/data-act="br-ask"[^>]*data-kind="place"[^>]*/g)][0]?.[0];
  assert.ok(ask, page.text());
  await page.tap('br-ask', Object.fromEntries([...ask.matchAll(/(data-[a-z]+)="([^"]*)"/g)].map(found => [found[1], found[2]])));
  assert.match(page.text(), /Whose payment was it\?.*\$104\.50 on.*Lee Sample, share \$104\.50.*Nothing is charged now, and the other share stays open/);
  await page.tap('br-go');
  assert.match(page.text(), /Pick who paid it\./);
  page.fields['br-payer'] = '2';
  await page.tap('br-go');
  assert.deepEqual(page.posts('place-payment').map(row => row.body.slot), [2]);
  assert.match(page.text(), /\$104\.50 is on that share\./);
  assert.deepEqual(await w.rows('select slot, status from recurring_billing_shares order by slot'), [{ slot: 1, status: 'due' }, { slot: 2, status: 'paid' }]);
  assert.equal(w.charges.length, 0);
});

test('a shop sale names which of the two payers bought it', async () => {
  const kid = await splitKid(w, { name: 'Finn', dueOn: plus(10), startOn: plus(-5) });
  const sale = { memberId: kid.member, locationId: 'waunakee', method: 'cash', paidOn: today, payerGuardianId: kid.lee.id, lineItems: [{ kind: 'category', category: 'retail', description: 'Belt bag', amountCents: 2000, qty: 1 }] };
  const saved = (await api(w.login(), 'POST', '/v1/pos/manual-payment', sale)).body as any;
  assert.equal(saved.persisted, true);
  const list = (await api(w.login(), 'GET', `/v1/pro-shop/sales?from=${today}&to=${today}`)).body as any;
  assert.deepEqual(list.sales.map((row: any) => row.payerName), ['Lee Sample']);
  const one = (await api(w.login(), 'GET', `/v1/pro-shop/sales/${saved.paymentRef}`)).body as any;
  assert.equal(one.sale.payerName, 'Lee Sample');
});

// ---- What a parent sees -------------------------------------------------------------

function script(file: string, extra: Record<string, unknown> = {}) {
  const context: Record<string, any> = { console, Promise, Intl, URLSearchParams, setTimeout, ...extra };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8'), context);
  return context;
}
const esc = (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('a parent sees only their own share and card, and agrees with their own tick', async () => {
  const kid = await splitKid(w, { name: 'Gia', cents: 20900, dueOn: plus(10), startOn: plus(-5), notAgreed: [1], noCard: [2] });
  const login = (email: string) => w.login({ role: 'guardian', email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined });
  const view = async (who: string, instead?: (path: string) => Reply | undefined) => {
    const { CrmMySplit } = script('my-split.js');
    const toasts: string[] = [];
    const sent: any[] = [];
    let waiting = 0;
    const ctx = { esc, live: true, render() {}, toast: (_tone: string, text: string) => toasts.push(text), api: async (path: string, init?: any) => {
      if (init) sent.push(init.body);
      waiting += 1;
      const reply = instead?.(path) || await api(who, init?.method || 'GET', path, init?.body);
      waiting -= 1;
      return { ok: reply.status < 300, ...reply };
    } };
    const wait = async () => { for (let calm = 0; calm < 20; calm += 1) { if (waiting) calm = 0; await new Promise(resolve => setImmediate(resolve)); } };
    CrmMySplit.load(ctx);
    await wait();
    return { html: () => CrmMySplit.html(ctx) as string, text: () => flat(CrmMySplit.html(ctx)), toasts, sent, separate: CrmMySplit.separate,
      async tap(act: string, el: Record<string, any>) { CrmMySplit.handle(act, { checked: el.checked, getAttribute: () => el.id }, ctx); await wait(); } };
  };
  const pat = await view(login(kid.pat.email));
  assert.match(pat.text(), /Your share of tuition Gia · Standard \$104\.50 Your share, each month.*We need your OK/);
  assert.match(pat.text(), new RegExp(`Visa ending ${kid.pat.profile.slice(-4)}`));
  assert.doesNotMatch(pat.html(), /Lee/);
  const id = attr(pat.html(), 'ms-agree', 'data-id');
  await pat.tap('ms-agree', { id });
  assert.deepEqual([pat.sent.length, /Tick the box to agree/.test(pat.text())], [0, true]);
  await pat.tap('ms-tick', { id, checked: true });
  await pat.tap('ms-agree', { id });
  assert.equal(pat.sent[0].agree, true);
  assert.match(pat.text(), /You are all set\. Next charge:/);
  assert.match(pat.toasts[0], /Nothing was charged/);

  const lee = await view(login(kid.lee.email));
  assert.match(lee.text(), /Add your card or bank account first/);
  assert.doesNotMatch(lee.html(), /ms-agree|Pat/);

  await w.pool.query('delete from split_agreements where split_id = $1', [kid.split]);
  const stale = await view(login(kid.pat.email), path => (path === '/v1/me/split/agree' ? { status: 409, body: { error: { code: 'terms_changed', message: 'The amounts changed. Read them again.' } } } : undefined));
  const again = attr(stale.html(), 'ms-agree', 'data-id');
  await stale.tap('ms-tick', { id: again, checked: true });
  await stale.tap('ms-agree', { id: again });
  assert.match(stale.text(), /The amounts changed\. Read them again\./);
  assert.doesNotMatch(stale.html(), / checked/, 'new words need a new tick');

  const together = await fresh();
  const parent = (await w.one('select email from guardians where id = $1', [together.pat])).email as string;
  const one = await view(w.login({ role: 'guardian', email: parent, familyIds: [together.kid.family], platformRole: undefined, canFinance: undefined }));
  assert.deepEqual([one.html(), one.separate()], ['', false], 'a family that pays together sees nothing new');
});

test('the emailed page keeps the token and the card number off the wire', async () => {
  const token = 'T'.repeat(32);
  const boot = (over: { hash?: string; search?: string; hostname?: string; complete?: any } = {}) => {
    const box = { innerHTML: '' };
    const fields: Record<string, any> = {};
    const node = (id: string) => (id === 'app' ? box : box.innerHTML.includes(`id="${id}"`) ? (fields[id] ||= { value: '', checked: false, hidden: true, textContent: '', on: {} as any, addEventListener(kind: string, fn: any) { this.on[kind] = fn; } }) : null);
    const calls: Array<{ url: string; body: any }> = [];
    const context = script('split-setup.js', {
      location: { hash: over.hash ?? '#t=' + token, search: over.search || '', hostname: over.hostname || 'staff.lvlupma.com' },
      document: { getElementById: node, querySelectorAll: () => [], head: { appendChild() {} }, createElement: () => ({}) },
      Accept: { dispatchData: (_data: any, done: any) => done({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'COMMON', dataValue: 'opaque-value-1' } }) },
      fetch: async (url: string, init: any) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        const open = { state: 'open', schoolId: 'waunakee', school: 'Waunakee', shares: [{ students: ['<b>Ana'], yourShareCents: 10450, every: 'each month', changes: [] }], firstChargeOn: null, feeText: null, agreeText: 'I agree.', agreeKey: 'key-1', expiresOn: '2027-01-11', canSave: true, message: null, accept: { apiLoginId: 'a', clientKey: 'c', environment: 'live' } };
        const answer = url.endsWith('/open') ? { ok: true, body: open } : over.complete || { ok: true, body: { state: 'done', message: 'This is done. Thank you.' } };
        return { ok: answer.ok, status: answer.ok ? 200 : 409, json: async () => answer.body };
      },
    });
    context.CrmSplitSetup.mount('app');
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    return { box, fields, calls, settle, async go() { fields['ss-go'].on.click(); await settle(); } };
  };
  const page = boot();
  await page.settle();
  assert.match(flat(page.box.innerHTML), /\$104\.50 each month.*The school will confirm your first charge date/);
  assert.doesNotMatch(page.box.innerHTML, /<b>Ana/);
  await page.go();
  assert.equal(page.fields['ss-message'].textContent, 'Check the card number.');
  Object.assign(page.fields['ss-pan'], { value: '4111' + ' 1111'.repeat(3) });
  Object.assign(page.fields['ss-exp'], { value: '04/31' });
  Object.assign(page.fields['ss-cvv'], { value: '123' });
  await page.go();
  assert.equal(page.fields['ss-message'].textContent, 'Tick the box to agree.');
  assert.equal(page.calls.length, 1, 'nothing is sent before the tick');
  page.fields['ss-agree'].checked = true;
  page.fields['ss-agree'].on.change();
  await page.go();
  assert.match(page.box.innerHTML, /You are all set/);
  assert.deepEqual(page.calls[1].body, { token, agree: true, agreeKey: 'key-1', methodType: 'card', opaqueData: { dataDescriptor: 'COMMON', dataValue: 'opaque-value-1' } });
  assert.ok(page.calls.every(call => !call.url.includes(token) && !JSON.stringify(call.body).includes('4111')));

  // Somebody who still has time to agree reads by when, not a first charge date that is over.
  const words = 'Your first payment of $104.50 is for January and is taken on January 4. After that it is taken on the 1st of each month.';
  const late = boot({ complete: { ok: true, body: { state: 'done', message: 'You are all set. Thank you.', shares: [{ students: ['Ana'], yourShareCents: 10450, every: 'each month', changes: [] }], firstChargeOn: '2027-01-01', firstWords: words, unpaid: [] } } });
  await late.settle();
  await late.go();
  Object.assign(late.fields['ss-pan'], { value: '4111' + ' 1111'.repeat(3) });
  Object.assign(late.fields['ss-exp'], { value: '04/31' });
  Object.assign(late.fields['ss-cvv'], { value: '123' });
  late.fields['ss-agree'].checked = true;
  late.fields['ss-agree'].on.change();
  await late.go();
  assert.ok(flat(late.box.innerHTML).includes(words));
  assert.doesNotMatch(late.box.innerHTML, /Your first charge is on/);

  const away = boot({ search: '?api=https://evil.example.test' });
  await away.settle();
  assert.match(away.calls[0].url, /^https:\/\/lvlup-crm-api-prod\./, 'a link cannot send the card form to another server');
  const bare = boot({ hash: '' });
  assert.match(bare.box.innerHTML, /This link has ended/);
  assert.equal(bare.calls.length, 0);
});

test('the words on these screens stay plain', () => {
  const here = (path: string) => new URL('../' + path, import.meta.url);
  for (const folder of ['ui/', 'preview/', 'src/']) {
    for (const file of readdirSync(here(folder)).filter(name => /\.(js|ts|html)$/.test(name))) {
      assert.doesNotMatch(readFileSync(here(folder + file), 'utf8'), /divorced/i, folder + file);
    }
  }
  const index = readFileSync(here('index.html'), 'utf8');
  assert.ok(index.indexOf('ui/split-pay.js') < index.indexOf('ui/staff.js'));
  for (const file of ['split-pay.css', 'split-pay.js', 'split-unpaid.js']) assert.ok(index.includes(`./ui/${file}?v=`));
  assert.match(readFileSync(here('preview/member.html'), 'utf8'), /ui\/my-split\.js/);
});
