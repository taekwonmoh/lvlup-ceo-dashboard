/**
 * The Upgrade step inside Change membership, against a stubbed API. Invented people and prices.
 * The page works out no money. Every amount below is what the stub answers, in cents, as the contract's worked examples give them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ANA, full, ok, TODAY } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const START = '2099-02-10';
const ROW = { id: 'ms1', locationId: 'waunakee', status: 'active', planId: 'old', planName: 'Standard', withNames: '', changeOn: null, changeTo: '', canChange: true };
const LISTS = { plans: [
  { planId: 'p4', group: 'Standard', name: 'Standard', offered: true, amountCents: 19900, pays: 'a month' }, { planId: 'adp', group: 'ADP', name: 'ADP', offered: true, amountCents: 25900, pays: 'a month' },
], canSeeOld: false };
/** What round 1 answers for a change that waits. No upgrade key. */
const PLAIN = { preview: true, same: false, planName: 'ADP', amountCents: 25900, pays: 'a month', effectiveOn: START, waiting: true, nextBillOn: '2099-02-15', nowCents: 19900, gymdeskCollects: false,
  nowPays: 'a month', paysOnChangeDayCents: 19900, fromPlanName: 'Standard', agreedPrice: false, movesSchool: false, fromLocationId: 'waunakee', toLocationId: 'waunakee',
  shared: false, students: [{ memberId: 'a1', name: 'Ana Alder' }], waitingChange: null, otherMemberships: [] as any[], alsoEnd: [], endsOn: null };
const WAITS = { transferId: 't9', toPlanId: 'adp', planName: 'ADP', toLocationId: 'waunakee', effectiveOn: '2099-03-01', amountCents: 25900, pays: 'a month', savedBy: 'lee@example.test', savedAt: '2026-12-20T15:00:00Z', alsoEnd: [] };
const ADD_ON = { membershipId: 'ms2', planName: 'ADP Add-On', locationId: 'waunakee', status: 'active', addOn: true, canEnd: true, amountCents: 5000, pays: 'every 4 weeks', nextBillOn: '2099-01-19', studentNames: 'Ana Alder', endsOn: null };
const RICH = { ...PLAIN, movesSchool: true, toLocationId: 'verona', shared: true, students: [{ memberId: 'a1', name: 'Ana Alder' }, { memberId: 'b2', name: 'Ben Alder' }], cancelsLater: { on: '2099-03-01', cents: 20900 }, gymdeskCollects: true,
  waitingChange: WAITS, otherMemberships: [{ ...ADD_ON, amountCents: 6000, pays: 'a month', nextBillOn: '2099-02-15' }] };

/** The school's card fee of 2.90% and bank fee of 0.80%, rounded half up, for each fee the examples use. */
const WITH_FEE: Record<number, { card: [number, number]; bank: [number, number] }> = {
  34900: { card: [1012, 35912], bank: [279, 35179] }, 29900: { card: [867, 30767], bank: [239, 30139] }, 24900: { card: [722, 25622], bank: [199, 25099] }, 20000: { card: [580, 20580], bank: [160, 20160] },
};
function feeOf(listCents: number, up: any = {}, maxDiscountCents = 10000, why = '') {
  const discountCents = why ? 0 : up.feeDiscountCents || 0;
  const dueCents = why ? 0 : listCents - discountCents;
  const both = WITH_FEE[dueCents];
  return { listCents: why ? 0 : listCents, discountCents, dueCents, maxDiscountCents, discountNote: up.feeDiscountNote || '', when: up.feeWhen || 'now', dueOn: up.feeWhen === 'start' ? START : TODAY, why,
    card: both ? { feeCents: both.card[0], totalCents: both.card[1] } : null, bank: both ? { feeCents: both.bank[0], totalCents: both.bank[1] } : null, canCharge: true };
}
function promoOf(up: any = {}, oldCents = 19900) {
  const keep = up.keepOldBills || 0;
  if (up.payInFull) return { offered: false, whyNot: 'paid_in_full', keepOldBills: 0, oldCents, keptDates: [], firstNewBillOn: '2099-02-15' };
  return { offered: true, whyNot: '', keepOldBills: keep, oldCents, keptDates: ['2099-02-15', '2099-03-15'].slice(0, keep), firstNewBillOn: ['2099-02-15', '2099-03-15', '2099-04-15'][keep] };
}
/** Standard $199.00 a month to ADP: $199.00 plus $60.00 is $259.00. The fee is $349.00. */
function adp(body: any, over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  const up = body.upgrade || {};
  const typed = typeof body.amountCents === 'number';
  return { ...PLAIN, effectiveOn: body.effectiveOn, amountCents: typed ? body.amountCents : 25900, agreedPrice: typed, ...top, upgrade: {
    kind: 'adp', programName: 'Athlete Development Program',
    tuition: { rule: typed ? 'typed' : 'standard_plus', standardCents: 19900, addCents: 6000, newCents: typed ? body.amountCents : 25900, pays: 'a month', cadence: 'monthly', agreed: typed },
    fee: feeOf(34900, up), promo: promoOf(up), access: { accessOn: up.accessOn || body.effectiveOn, min: TODAY, max: body.effectiveOn },
    year: null, prepaid: null, merge: null, backgroundCheck: { due: false, cents: 5000, byBirthDate: false }, warnings: [], ...over,
  } };
}
const stop = (code: string, message: string, status = 409): Reply => ({ status, body: { error: { code, message }, charged: false } });
/** What the server answers once an upgrade is saved. */
const saved = (due: Record<string, unknown> | null = { dueOn: TODAY, canTake: true, why: '' }, more: Record<string, unknown> = {}) => ({
  transfer: {}, amountCents: 25900, waiting: true, effectiveOn: START, charged: false, ...more,
  upgrade: { upgradeId: 'u1', memberId: ANA, memberName: 'Ana Alder', programName: 'Athlete Development Program', kind: 'adp', state: 'waiting', startOn: START, accessOn: START,
    dues: due ? [{ dueId: 'd1', upgradeId: 'u1', kind: 'fee', label: 'Upgrade fee', seq: 1, of: 1, amountCents: 34900, state: 'due', late: false, ...due }] : [] },
});

async function profile(answer: (body: any) => Reply | Promise<Reply> | 'lost', row: object = {}, canSetPrice = true, desk: Record<string, unknown> = {}) {
  const sent: any[] = [];
  const page = bootDesk('#members', (path, body, method = 'GET') => {
    if (path === '/v1/enroll/plans') return ok(LISTS);
    if (path === '/v1/memberships/ms1/transfer' && method === 'POST') {
      sent.push(body);
      const reply = answer(body);
      if (reply === 'lost') throw new TypeError('no answer');
      return reply;
    }
    const reply = full(path) as { status: number; body: any };
    return path === '/v1/desk/members/' + ANA ? ok({ ...reply.body, memberships: [{ ...ROW, ...row }], canSetPrice, ...desk }) : reply;
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('open', { 'data-id': ANA });
  const set = async (key: string, value: string | boolean, id = '') => { page.type('pc-field', { 'data-key': key, ...(id ? { 'data-id': id } : {}) }, value); await page.settle(); };
  const text = () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  /** The form or the step that is open, with today's date taken out. */
  const card = () => { const html = page.html(); const from = html.indexOf('<div class="life-form card">'); const to = html.indexOf('</button></div></div>', from); return from < 0 || to < 0 ? '' : html.slice(from, to + 21).split(TODAY).join('TODAY'); };
  const saveButton = () => /<button[^>]*data-act="pc-save"[^>]*>/.exec(page.html())?.[0] || '';
  return { ...page, sent, click, set, text, card, saveButton, last: () => sent[sent.length - 1] };
}
type Page = Awaited<ReturnType<typeof profile>>;
/** Opens the form, picks ADP for the start day, and asks for the price. */
async function toStep(page: Page) {
  await page.click('pc-open', { 'data-id': 'ms1' });
  await page.set('planId', 'adp');
  await page.set('on', START);
  await page.click('pc-next');
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('with the switch off the answer has no upgrade key, and the form is the round 1 form to the letter', async () => {
  // These are the sha256 of the markup that round 1 (commit fc7cce44) draws for the same answers, taken before the Upgrade step was written.
  const ROUND_1: Record<string, string> = {
    'plain form': '445e0ab9be57e20c068e57cde600bc5644d44f9429841afe3755d916c3c21b3a', 'plain confirm': 'ace0eb1779ff68466c2dcd981c1b58f7faceb1a5142fdade756048a630e70779',
    'rich form': '445e0ab9be57e20c068e57cde600bc5644d44f9429841afe3755d916c3c21b3a', 'rich confirm': '1d753bd8861484e401fc60bb6801b39955f4465fd6097fb050212c22c3387ad0',
    'desk form': '10fdddd8aa4bc8c96073b05e223bcaaa900e22945e7a11bee091fcc035dbe4e7', 'desk confirm': 'ace0eb1779ff68466c2dcd981c1b58f7faceb1a5142fdade756048a630e70779',
  };
  for (const [name, next, row, price] of [['plain', PLAIN, {}, true], ['rich', RICH, { split: true }, true], ['desk', PLAIN, {}, false]] as const) {
    const page = await profile(body => ok(body.preview ? next : { transfer: {}, amountCents: 25900, waiting: true, effectiveOn: START }), row, price);
    await page.click('pc-open', { 'data-id': 'ms1' });
    assert.equal(sha(page.card()), ROUND_1[name + ' form'], name + ' form');
    await page.set('planId', 'adp');
    await page.set('on', START);
    await page.click('pc-next');
    assert.equal(sha(page.card()), ROUND_1[name + ' confirm'], name + ' confirm');
    assert.doesNotMatch(page.html(), /data-key="up-|Save upgrade|Upgrade fee|Class access starts/);
    assert.match(page.html(), /data-act="pc-save">Yes, change it</);
    // A tick in the round 1 step asks the server nothing.
    if (name === 'rich') { await page.set('replace', true); await page.set('shared', true); await page.set('end', true, 'ms2'); assert.equal(page.sent.length, 1); }
    if (name !== 'plain') continue;
    await page.click('pc-save');
    assert.deepEqual(page.sent, [
      { toLocationId: 'waunakee', toPlanId: 'adp', effectiveOn: START, reason: '', preview: true },
      { toLocationId: 'waunakee', toPlanId: 'adp', effectiveOn: START, reason: '', expectedCents: 25900 },
    ], 'what is sent is what round 1 sent, with no upgrade object');
    assert.match(page.text(), /Saved\. The membership and the price change on Feb 10, 2099\. Nothing was charged\./);
  }
});

test('a manager who changes a prepaid student to a plan that is not an upgrade reads the prepaid sentence, and the step stays round 1', async () => {
  const note = 'Ana is prepaid through Aug 31, 2099. No bill is due before then.';
  const page = await profile(body => ok(body.preview ? { ...PLAIN, prepaid: { paidThroughOn: '2099-08-31', message: note } } : { transfer: {}, amountCents: 25900, waiting: true, effectiveOn: START }));
  await toStep(page);
  assert.match(page.card(), /<p class="note">Ana is prepaid through Aug 31, 2099\. No bill is due before then\.<\/p>/);
  assert.match(page.html(), /data-act="pc-save">Yes, change it</);
  assert.doesNotMatch(page.html(), /data-key="up-|Save upgrade/);
  await page.click('pc-save');
  assert.deepEqual(page.last(), { toLocationId: 'waunakee', toPlanId: 'adp', effectiveOn: START, reason: '', expectedCents: 25900 }, 'the save is the round 1 save');
  // The note is the only thing that differs from the round 1 step.
  const plain = await profile(body => ok(PLAIN));
  await toStep(plain);
  const again = await profile(body => ok({ ...PLAIN, prepaid: { paidThroughOn: '2099-08-31', message: note } }));
  await toStep(again);
  assert.equal(again.card().replace('<p class="note">' + note + '</p>', ''), plain.card());
});

test('the first question never carries an upgrade object, so a server with the switch off is asked what round 1 asked', async () => {
  const page = await profile(body => ok(adp(body)));
  await toStep(page);
  assert.deepEqual(page.sent, [{ toLocationId: 'waunakee', toPlanId: 'adp', effectiveOn: START, reason: '', preview: true }]);
});

test('an ADP upgrade shows the tuition, the two dates, the fee with its card and bank totals, and saves only after the family agreed', async () => {
  const page = await profile(body => ok(body.preview ? adp(body) : saved()));
  await toStep(page);
  const text = page.text();
  assert.match(page.card(), /^<div class="life-form card"><strong>Upgrade<\/strong><p>Ana is moving to Athlete Development Program\.<\/p>/);
  // Standard 19900 a month plus 6000 is 25900.
  assert.match(text, /New tuition is \$259\.00 a month\. That is \$199\.00 plus \$60\.00\./);
  assert.match(text, /The family keeps paying monthly\. The bill day does not change\./);
  assert.match(text, /Agreed price, if the family was promised a different one/);
  assert.match(text, /New price starts The first bill on or after this day is at the new price\./);
  assert.match(text, /Class access starts Pick the day Ana can join Athlete Development Program classes\. It can be before the new price starts\./);
  assert.match(page.html(), new RegExp(`id="pc-on" data-act="pc-field" data-key="on" value="${START}" type="date" min="${TODAY}"`));
  assert.match(page.html(), new RegExp(`id="pc-up-accessOn" data-act="pc-field" data-key="up-accessOn" value="${START}" type="date" min="${TODAY}" max="${START}"`));
  // Fee 34900. Card fee 1012, total 35912. Bank fee 279, total 35179.
  assert.match(text, /Upgrade fee is \$349\.00\. It is not taxed\. It is never returned\. It does not pay tuition\./);
  assert.match(text, /Is there a promotion on the fee\? No \$50\.00 off \$75\.00 off \$100\.00 off Other amount You can take up to \$100\.00 off\. Only an owner can take off more\./);
  assert.match(text, /When do we charge the fee\? Today On Feb 10, 2099, the day the new price starts/);
  assert.match(text, /On a card the fee is \$349\.00 plus a card fee of \$10\.12\. The total is \$359\.12\./);
  assert.match(text, /From a bank account the fee is \$349\.00 plus a bank fee of \$2\.79\. The total is \$351\.79\./);
  assert.match(text, /Nothing is charged when you save\. A school lead or an owner presses Charge fee\./);
  assert.match(text, /Is there a promotion on tuition\? No\. The new price starts with the first bill\. Old price for 1 more bill Old price for 2 more bills/);
  assert.match(text, /The family agreed to the fee and the new price/);
  assert.doesNotMatch(text, /Fee after the promotion|Name the promotion|Pay a year in full|is prepaid|has two bills|Legacy|The membership and the price both change/);
  assert.doesNotMatch(page.html(), /name="pc-up-(rhythm|cadence)"|every 2 weeks/, 'nobody picks a rhythm for the bill, and there is no 2 week choice');

  // Without the yes of the family nothing is sent.
  assert.match(page.saveButton(), /disabled/);
  await page.click('pc-save');
  assert.equal(page.sent.length, 1);
  await page.set('up-agreed', true);
  assert.equal(page.sent.length, 1, 'the yes asks the server nothing');
  assert.doesNotMatch(page.saveButton(), /disabled/);
  await page.click('pc-save');
  assert.deepEqual(page.last(), { toLocationId: 'waunakee', toPlanId: 'adp', effectiveOn: START, reason: '', expectedCents: 25900,
    upgrade: { feeWhen: 'now', keepOldBills: 0, agreed: true, expectedFeeCents: 34900 } });
  assert.match(page.text(), /Saved\. Ana moves to Athlete Development Program on Feb 10, 2099\. Nothing was charged\. The upgrade fee is ready to charge under Upgrade payments\./);
  assert.equal(page.count('/v1/desk/members/' + ANA), 2, 'the profile is read again');
});

test('a promotion on the fee is priced by the server, needs a name, and takes the yes of the family back off', async () => {
  const page = await profile(body => ok(body.preview ? adp(body) : saved({ dueOn: TODAY, canTake: false, why: 'role', amountCents: 29900 })));
  await toStep(page);
  await page.set('up-agreed', true);
  await page.set('up-fee', '5000');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, feeDiscountCents: 5000, feeDiscountNote: '' });
  assert.equal(page.last().preview, true);
  // 34900 less 5000 is 29900. Card fee 867, total 30767. Bank fee 239, total 30139.
  assert.match(page.text(), /Name the promotion Fee after the promotion is \$299\.00\./);
  assert.match(page.text(), /On a card the fee is \$299\.00 plus a card fee of \$8\.67\. The total is \$307\.67\./);
  assert.match(page.text(), /From a bank account the fee is \$299\.00 plus a bank fee of \$2\.39\. The total is \$301\.39\./);
  assert.match(page.html(), /data-key="up-fee" value="5000" checked/);
  assert.doesNotMatch(page.html(), /data-key="up-agreed" checked/, 'the amounts are new, so the family is asked again');
  assert.match(page.saveButton(), /disabled/);
  await page.set('up-agreed', true);
  const asked = page.sent.length;
  await page.click('pc-save');
  assert.equal(page.sent.length, asked, 'money off with no name is not sent');
  assert.match(page.text(), /Name the promotion for the money off\./);
  await page.set('up-feeNote', 'Spring open house');
  assert.equal(page.last().upgrade.feeDiscountNote, 'Spring open house');
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, feeDiscountCents: 5000, feeDiscountNote: 'Spring open house', agreed: true, expectedFeeCents: 29900 });
  assert.equal(page.last().preview, undefined);
  // This login cannot charge, so it is told who can.
  assert.match(page.text(), /Nothing was charged\. Ask a school lead or an owner to charge the upgrade fee today\./);

  // 34900 less 10000 is 24900. Card fee 722, total 25622. Bank fee 199, total 25099.
  const most = await profile(body => ok(adp(body)));
  await toStep(most);
  await most.set('up-fee', '10000');
  assert.match(most.text(), /Fee after the promotion is \$249\.00\./);
  assert.match(most.text(), /plus a card fee of \$7\.22\. The total is \$256\.22\./);
  assert.match(most.text(), /plus a bank fee of \$1\.99\. The total is \$250\.99\./);
  await most.set('up-fee', '0');
  assert.deepEqual(most.last().upgrade, { feeWhen: 'now', keepOldBills: 0 });
  assert.doesNotMatch(most.text(), /Fee after the promotion|Name the promotion/);
});

test('more off than the login may give is stopped by the server, in its words, and nothing can be saved until it is fixed', async () => {
  const tooBig = 'You can take up to $100.00 off the fee. Only an owner can take off more.';
  const page = await profile(body => (body.upgrade && body.upgrade.feeDiscountCents > 10000 ? stop('discount_too_big', tooBig) : ok(body.preview ? adp(body) : saved())));
  await toStep(page);
  await page.set('up-fee', 'other');
  assert.equal(page.sent.length, 1, 'an empty box asks nothing');
  assert.match(page.html(), /<label>Other amount<input id="pc-up-feeOther" data-caret="pc-up"/);
  await page.set('up-feeOther', 'lots');
  assert.equal(page.sent.length, 1);
  assert.match(page.text(), /Enter the money off like 50 or 62\.50\./);
  await page.set('up-feeOther', '150');
  assert.equal(page.last().upgrade.feeDiscountCents, 15000);
  assert.match(page.text(), /You can take up to \$100\.00 off the fee\. Only an owner can take off more\./);
  assert.doesNotMatch(page.text(), /Fee after the promotion|On a card the fee is|New tuition is/, 'amounts that no longer match are not shown');
  await page.set('up-agreed', true);
  assert.match(page.saveButton(), /disabled/);
  await page.click('pc-save');
  assert.equal(page.sent.every(body => body.preview === true), true, 'nothing was saved');
  await page.set('up-feeOther', '62.50');
  assert.equal(page.last().upgrade.feeDiscountCents, 6250);
  assert.match(page.text(), /New tuition is \$259\.00 a month\./);
  assert.doesNotMatch(page.text(), /Only an owner can take off more\. Only an owner/);

  // Legacy: only an owner takes money off, so this login is offered no choice.
  const none = await profile(body => ok(adp(body, { kind: 'legacy', programName: 'Legacy', fee: feeOf(20000, body.upgrade, 0) })));
  await toStep(none);
  assert.match(none.text(), /Upgrade fee is \$200\.00\.[^?]*Only an owner can take money off this fee\. When do we charge the fee\?/);
  assert.doesNotMatch(none.html(), /data-key="up-fee"/);
  // An owner has no limit line.
  const owner = await profile(body => ok(adp(body, { fee: feeOf(34900, body.upgrade, 34900) })));
  await toStep(owner);
  assert.match(owner.html(), /data-key="up-fee" value="10000"/);
  assert.doesNotMatch(owner.text(), /You can take up to|Only an owner/);
});

test('staff choose to charge the fee today or on the start day, and the day class access starts is its own date', async () => {
  const late = 'Class access cannot start after the new price starts. Pick the same day or an earlier one.';
  const page = await profile(body => (body.upgrade && body.upgrade.accessOn > body.effectiveOn ? stop('bad_access_date', late) : ok(body.preview ? adp(body) : saved({ dueOn: START, canTake: false, why: 'not_yet' }))));
  await toStep(page);
  assert.match(page.html(), /data-key="up-when" value="now" checked/);
  await page.set('up-when', 'start');
  assert.equal(page.last().upgrade.feeWhen, 'start');
  assert.match(page.html(), /data-key="up-when" value="start" checked/);
  await page.set('up-accessOn', '2099-02-01');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'start', keepOldBills: 0, accessOn: '2099-02-01' });
  assert.match(page.html(), /id="pc-up-accessOn"[^>]*value="2099-02-01"/);
  await page.set('up-accessOn', '2099-03-01');
  assert.match(page.text(), /Class access cannot start after the new price starts\. Pick the same day or an earlier one\./);
  assert.match(page.saveButton(), /disabled/);
  await page.set('up-accessOn', '2099-02-05');
  assert.doesNotMatch(page.text(), /Class access cannot start/);
  // A new start day is asked about too. A day that has passed is stopped on the page.
  await page.set('on', '2020-01-01');
  assert.match(page.text(), /That day has passed\. Pick today or a later day\./);
  const asked = page.sent.length;
  await page.set('on', '2099-02-20');
  assert.equal(page.sent.length, asked + 1);
  assert.equal(page.last().effectiveOn, '2099-02-20');
  await page.set('on', START);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'start', keepOldBills: 0, accessOn: '2099-02-05', agreed: true, expectedFeeCents: 34900 });
  assert.match(page.text(), /Nothing was charged\. The upgrade fee is due on Feb 10, 2099\. It will be on the list of upgrade payments to take\./);
});

test('the tuition promotion keeps the old price for one or two bills, and is not offered on a split bill', async () => {
  const page = await profile(body => ok(body.preview ? adp(body) : saved()));
  await toStep(page);
  // Monthly, old 19900, new 25900, start Feb 10, next bill Feb 15, two bills kept. Feb 15 and Mar 15 stay 19900. Apr 15 is the first at 25900.
  await page.set('up-keep', '2');
  assert.equal(page.last().upgrade.keepOldBills, 2);
  assert.match(page.text(), /The bills on Feb 15, 2099 and Mar 15, 2099 stay \$199\.00\. The new price starts with the bill on Apr 15, 2099\./);
  await page.set('up-keep', '1');
  assert.match(page.text(), /The bill on Feb 15, 2099 stays \$199\.00\. The new price starts with the bill on Mar 15, 2099\./);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 1, agreed: true, expectedFeeCents: 34900 });

  const split = await profile(body => ok(adp(body, { promo: { offered: false, whyNot: 'split', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: '2099-02-15' } })), { split: true });
  await toStep(split);
  assert.match(split.text(), /This bill is split between two payers\. The tuition promotion is not offered here\. Ask an owner\./);
  assert.match(split.text(), /This bill is split between two parents\./, 'the round 1 warning stays');
  assert.doesNotMatch(split.html(), /data-key="up-keep"/);
});

/** Paid in full, as the server offers it while its switch is on. */
function yearOf(up: any, eachCents: number, payments: 12 | 13, lumpCents: number) {
  if (up.keepOldBills) return { offered: false, whyNot: 'promo', payments, eachCents, fullCents: eachCents * payments, lumpCents, savesCents: eachCents * payments - lumpCents, from: '', through: '', nextBillOn: '', picked: false };
  return { offered: true, whyNot: '', payments, eachCents, fullCents: eachCents * payments, lumpCents, savesCents: eachCents * payments - lumpCents,
    from: '2099-02-15', through: '2100-02-14', nextBillOn: '2100-02-15', picked: up.payInFull === true };
}

test('paid in full shows the year, the 15 percent off and the dates, and is never used with the tuition promotion', async () => {
  // Monthly: 12 payments of 25900 is 310800. Less 15 percent it is 264180. The family saves 46620.
  const page = await profile(body => ok(body.preview ? adp(body, { year: yearOf(body.upgrade || {}, 25900, 12, 264180) }) : saved()));
  await toStep(page);
  assert.match(page.text(), /Pay a year in full One year is 12 payments of \$259\.00\. That is \$3,108\.00\. Less 15 percent it is \$2,641\.80\. The family saves \$466\.20\./);
  assert.doesNotMatch(page.text(), /It covers the bills/);
  await page.set('up-keep', '1');
  assert.doesNotMatch(page.html(), /data-key="up-year"/);
  assert.match(page.text(), /The tuition promotion is not used with paid in full\./);
  await page.set('up-keep', '0');
  await page.set('up-year', true);
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, payInFull: true });
  assert.match(page.text(), /It covers the bills from Feb 15, 2099 through Feb 14, 2100\. The next bill after that is on Feb 15, 2100\./);
  assert.match(page.text(), /The card fee is added when it is charged\. A school lead or an owner presses Charge the year\./);
  assert.match(page.text(), /The tuition promotion is not used with paid in full\./);
  assert.doesNotMatch(page.html(), /data-key="up-keep"/);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, payInFull: true, agreed: true, expectedFeeCents: 34900, expectedLumpCents: 264180 });

  // Every 4 weeks is 13 payments: 13 of 25400 is 330200. Less 15 percent it is 280670. The family saves 49530.
  const four = await profile(body => ok(adp(body, { tuition: { rule: 'standard_plus', standardCents: 19900, addCents: 5500, newCents: 25400, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false }, year: yearOf(body.upgrade || {}, 25400, 13, 280670) }, { amountCents: 25400, pays: 'every 4 weeks' })));
  await toStep(four);
  assert.match(four.text(), /New tuition is \$254\.00 every 4 weeks\. That is \$199\.00 plus \$55\.00\./);
  assert.match(four.text(), /The family keeps paying every 4 weeks\. The bill day does not change\./);
  assert.match(four.text(), /One year is 13 payments of \$254\.00\. That is \$3,302\.00\. Less 15 percent it is \$2,806\.70\. The family saves \$495\.30\./);

  const other = await profile(body => ok(adp(body, { year: { offered: false, whyNot: 'rhythm' } })));
  await toStep(other);
  assert.match(other.text(), /Paid in full is for families who pay monthly or every 4 weeks\. Ask an owner\./);
  assert.doesNotMatch(other.html(), /data-key="up-year"/);
  const split = await profile(body => ok(adp(body, { year: { offered: false, whyNot: 'split' } })));
  await toStep(split);
  assert.match(split.text(), /This bill is split between two payers\. Paid in full is not offered here\. Ask an owner\./);
});

test('a Standard 3x student: the step says the price starts from the 2x price, says when the bill goes down, and shows the Tiger Leaders refusal', async () => {
  // Standard 3x 27900 every 4 weeks. The 2x price 22400 plus 5500 is 27900.
  const how = 'This student is on Standard 3x. The upgrade price starts from the Standard 2x price, $224.00, so it is the same as for a 2x student.';
  const three = await profile(body => ok(adp(body, { tuition: { rule: 'standard_plus', standardCents: 22400, addCents: 5500, newCents: 27900, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false,
    threeX: { nowCents: 27900, twoXCents: 22400, twoXPlanName: 'Standard', message: how } } }, { amountCents: 27900, pays: 'every 4 weeks', nowCents: 27900 })));
  await toStep(three);
  assert.match(three.text(), /New tuition is \$279\.00 every 4 weeks\. That is \$224\.00 plus \$55\.00\./);
  assert.ok(three.text().includes(how));
  // The server says when a bill goes down, and the page shows its words.
  const lower = 'This bill goes down from $289.00 to $279.00. A Standard 3x student pays the same after the upgrade as a 2x student.';
  const down = await profile(body => ok(adp(body, { warnings: [{ code: 'three_x_lower', message: lower }],
    tuition: { rule: 'standard_plus', standardCents: 22400, addCents: 5500, newCents: 27900, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false, threeX: { nowCents: 28900, twoXCents: 22400, twoXPlanName: 'Standard', message: how } } },
    { amountCents: 27900, pays: 'every 4 weeks', nowCents: 28900 })));
  await toStep(down);
  assert.ok(down.text().includes(how) && down.text().includes(lower));
  // Tiger Leaders from 3x is refused by the server. The page shows the words and offers no save.
  const no = 'Standard 3x is not offered at the Tiger Leaders level. A Standard 3x student cannot be upgraded to Tiger Leaders. Nothing was saved.';
  const refused = await profile(() => stop('three_x_no_tigers', no));
  await toStep(refused);
  assert.ok(refused.text().includes(no));
  assert.doesNotMatch(refused.html(), /data-act="pc-save"/);
  // A 2x student is told nothing about sizes.
  const two = await profile(body => ok(adp(body)));
  await toStep(two);
  assert.doesNotMatch(two.text(), /Standard 3x/);
});

test('Tiger Leaders adds $30 a month or $25 every 4 weeks, and a Tiger Leader who moves to ADP pays no second fee', async () => {
  // Standard 18900 a month plus 3000 is 21900.
  const month = await profile(body => ok(adp(body, { kind: 'tiger_leaders', programName: 'Tiger Leaders', tuition: { rule: 'standard_plus', standardCents: 18900, addCents: 3000, newCents: 21900, pays: 'a month', cadence: 'monthly', agreed: false }, fee: feeOf(34900, body.upgrade, 0) }, { amountCents: 21900 })));
  await toStep(month);
  assert.match(month.text(), /Ana is moving to Tiger Leaders\. New tuition is \$219\.00 a month\. That is \$189\.00 plus \$30\.00\./);
  assert.match(month.text(), /Pick the day Ana can join Tiger Leaders classes\./);
  // Standard 18900 every 4 weeks plus 2500 is 21400.
  const four = await profile(body => ok(adp(body, { kind: 'tiger_leaders', programName: 'Tiger Leaders', tuition: { rule: 'standard_plus', standardCents: 18900, addCents: 2500, newCents: 21400, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false }, fee: feeOf(34900, body.upgrade, 0) }, { amountCents: 21400, pays: 'every 4 weeks' })));
  await toStep(four);
  assert.match(four.text(), /New tuition is \$214\.00 every 4 weeks\. That is \$189\.00 plus \$25\.00\./);
  // That Tiger Leader to ADP: 21400 plus 3000 is 24400, which is 18900 plus 5500. No fee.
  const moves = await profile(body => ok(body.preview ? adp(body, { kind: 'tl_to_adp', tuition: { rule: 'current_plus', standardCents: 21400, addCents: 3000, newCents: 24400, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false },
    fee: feeOf(34900, body.upgrade, 0, 'tiger_leader'), promo: { offered: false, whyNot: 'kind' } }, { amountCents: 24400, pays: 'every 4 weeks' }) : saved(null, { amountCents: 24400 })));
  await toStep(moves);
  assert.match(moves.text(), /New tuition is \$244\.00 every 4 weeks\. That is \$214\.00 plus \$30\.00\./);
  assert.match(moves.text(), /No upgrade fee\. Ana already paid it as a Tiger Leader\./);
  assert.doesNotMatch(moves.text(), /Upgrade fee is|When do we charge the fee|Is there a promotion/);
  await moves.set('up-agreed', true);
  await moves.click('pc-save');
  assert.deepEqual([moves.last().expectedCents, moves.last().upgrade], [24400, { feeWhen: 'now', keepOldBills: 0, agreed: true, expectedFeeCents: 0 }]);
  assert.match(moves.text(), /Saved\. Ana moves to Athlete Development Program on Feb 10, 2099\. Nothing was charged\./);
  assert.doesNotMatch(moves.text(), /The upgrade fee is|to charge the upgrade fee/, 'there is no fee to take');
  const paid = await profile(body => ok(adp(body, { fee: feeOf(34900, body.upgrade, 10000, 'already_paid') })));
  await toStep(paid);
  assert.match(paid.text(), /No upgrade fee\. It was already paid\./);
  assert.doesNotMatch(paid.text(), /When do we charge the fee/);
});

test('Legacy says it is by invitation, replaces the tuition, and reminds about the background check without charging it', async () => {
  const legacy = (body: any, byBirthDate = false) => adp(body, { kind: 'legacy', programName: 'Legacy',
    tuition: { rule: 'legacy', standardCents: 25400, addCents: 0, newCents: 29900, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false }, fee: feeOf(20000, body.upgrade, 0), promo: { offered: false, whyNot: 'kind' },
    backgroundCheck: { due: byBirthDate || (body.upgrade || {}).backgroundCheck === true, cents: 5000, byBirthDate } }, { amountCents: 29900, pays: 'every 4 weeks', planName: 'Legacy' });
  const page = await profile(body => ok(body.preview ? legacy(body) : saved()));
  await toStep(page);
  assert.match(page.text(), /Ana is moving to Legacy\. Legacy is by invitation\. Legacy tuition is \$299\.00 every 4 weeks\. It replaces the tuition Ana pays now\./);
  // Fee 20000. Card fee 580, total 20580. Bank fee 160, total 20160.
  assert.match(page.text(), /Upgrade fee is \$200\.00\./);
  assert.match(page.text(), /On a card the fee is \$200\.00 plus a card fee of \$5\.80\. The total is \$205\.80\./);
  assert.match(page.text(), /From a bank account the fee is \$200\.00 plus a bank fee of \$1\.60\. The total is \$201\.60\./);
  assert.match(page.text(), /Ana is 18 or older/);
  assert.doesNotMatch(page.text(), /background check/);
  await page.set('up-adult', true);
  assert.equal(page.last().upgrade.backgroundCheck, true);
  assert.match(page.text(), /A one time background check of \$50\.00 is due\. It is not charged here\. We will remind you\./);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, backgroundCheck: true, agreed: true, expectedFeeCents: 20000 });
  // The birth date on file already says 18: the box is ticked and cannot be taken off.
  const adult = await profile(body => ok(legacy(body, true)));
  await toStep(adult);
  assert.match(adult.html(), /data-key="up-adult" checked disabled/);
  assert.match(adult.text(), /A one time background check of \$50\.00 is due\./);
});

/** A prepaid student, as a manager sees it while paid in full is on. Start Mar 1, prepaid through Aug 31: six whole months, or six whole 4 week periods. */
function prepaidOf(up: any = {}, paidThroughOn: string | null = '2099-08-31') {
  const pre = up.prepaid || {};
  const extra = { monthly: 6000, every_4_weeks: 5500 } as Record<string, number>;
  const known = pre.rhythm && typeof pre.periodsLeft === 'number';
  const total = known ? pre.periodsLeft * extra[pre.rhythm] : null;
  return { paidThroughOn, extra, proposed: paidThroughOn ? { monthly: 6, every_4_weeks: 6 } : { monthly: null, every_4_weeks: null }, rhythm: pre.rhythm || null, periodsLeft: known ? pre.periodsLeft : null, choice: pre.choice || null,
    extraTotalCents: total, lumpCents: total === null ? null : Math.floor((total * 85 + 50) / 100), canChoose: true };
}

test('a prepaid upgrade asks a manager how the rest of the year is counted and paid, with the server\'s sums', async () => {
  const page = await profile(body => ok(body.preview ? adp(body, { prepaid: prepaidOf(body.upgrade), promo: { offered: false, whyNot: 'prepaid' } }) : saved()));
  await page.click('pc-open', { 'data-id': 'ms1' });
  await page.set('planId', 'adp');
  await page.set('on', START);
  await page.set('price', '259');
  await page.click('pc-next');
  assert.match(page.text(), /Ana is prepaid through Aug 31, 2099\. How do we count the rest of the prepaid year\? By month\. 12 payments a year\. \$60\.00 each\. Every 4 weeks\. 13 payments a year\. \$55\.00 each\./);
  assert.match(page.text(), /Bill after the prepaid time ends/);
  assert.match(page.text(), /A school lead or an owner takes each of these payments\. Nothing is charged by itself\./);
  assert.doesNotMatch(page.text(), /Pay periods left|How does the family pay|Agreed price, if the family|Is there a promotion on tuition/);
  await page.set('up-rhythm', 'every_4_weeks');
  assert.deepEqual(page.last().upgrade.prepaid, { rhythm: 'every_4_weeks', periodsLeft: 6 });
  assert.match(page.html(), /id="pc-up-periods"[^>]*value="6"/);
  assert.match(page.text(), /Pay periods left 6 whole pay periods fit before Aug 31, 2099\. Change the number if the family agreed to something else\./);
  // Every 4 weeks: 6 of 5500 is 33000. Less 15 percent it is 28050.
  assert.match(page.text(), /How does the family pay the extra\? Each pay period\. 6 payments of \$55\.00\. Total \$330\.00\. All at once\. \$330\.00 less 15 percent is \$280\.50\./);
  await page.set('up-rhythm', 'monthly');
  // Monthly: 6 of 6000 is 36000. Less 15 percent it is 30600.
  assert.match(page.text(), /Each pay period\. 6 payments of \$60\.00\. Total \$360\.00\. All at once\. \$360\.00 less 15 percent is \$306\.00\./);
  // Seven periods every 4 weeks, typed by the manager: 7 of 5500 is 38500. Less 15 percent it is 32725.
  await page.set('up-rhythm', 'every_4_weeks');
  await page.set('up-periods', '7');
  assert.deepEqual(page.last().upgrade.prepaid, { rhythm: 'every_4_weeks', periodsLeft: 7 });
  assert.match(page.text(), /Each pay period\. 7 payments of \$55\.00\. Total \$385\.00\. All at once\. \$385\.00 less 15 percent is \$327\.25\./);
  await page.set('up-periods', 'some');
  assert.match(page.text(), /Type how many pay periods are left\./);
  await page.set('up-periods', '6');
  await page.set('up-agreed', true);
  const asked = page.sent.length;
  await page.click('pc-save');
  assert.equal(page.sent.length, asked, 'nothing is saved until the family chose how to pay');
  assert.match(page.text(), /Choose how the rest of the prepaid year is counted and how the family pays\./);
  await page.set('up-choice', 'lump');
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.equal(page.last().amountCents, 25900);
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, prepaid: { rhythm: 'every_4_weeks', periodsLeft: 6, choice: 'lump' }, agreed: true, expectedFeeCents: 34900, expectedLumpCents: 28050 });

  // The extra each pay period sends no lump to check.
  const each = await profile(body => ok(body.preview ? adp(body, { prepaid: prepaidOf(body.upgrade, null) }) : saved()));
  await toStep(each);
  assert.match(each.text(), /Ana is prepaid\. We do not have the end date on file\./);
  await each.set('up-rhythm', 'monthly');
  assert.deepEqual(each.last().upgrade.prepaid, { rhythm: 'monthly' });
  assert.match(each.text(), /Pay periods left Type how many pay periods are left\./);
  assert.doesNotMatch(each.text(), /How does the family pay/);
  // Tiger Leaders, monthly, 5 left: the server's extra is 3000 each. Here ADP: 5 of 6000 is 30000.
  await each.set('up-periods', '5');
  assert.match(each.text(), /Each pay period\. 5 payments of \$60\.00\. Total \$300\.00\. All at once\. \$300\.00 less 15 percent is \$255\.00\./);
  await each.set('up-choice', 'extra');
  await each.set('up-agreed', true);
  await each.click('pc-save');
  assert.deepEqual(each.last().upgrade, { feeWhen: 'now', keepOldBills: 0, prepaid: { rhythm: 'monthly', periodsLeft: 5, choice: 'extra' }, agreed: true, expectedFeeCents: 34900 });

  // Paid in full is off, so the manager is only told. The server has already stopped the save.
  const told = await profile(body => ok(adp(body, { prepaid: { ...prepaidOf(), canChoose: false } })));
  await toStep(told);
  assert.match(told.text(), /Ana is prepaid through Aug 31, 2099\./);
  assert.doesNotMatch(told.html(), /data-key="up-rhythm"/);
});

test('two bills go onto one bill of the two amounts added, only after a tick, and the add-on ends with the change', async () => {
  // Standard 18900 every 4 weeks and an ADP add-on of 5000 every 4 weeks, both due Jan 19: one bill of 23900.
  // The answer is the server's: the clean-up is offered before any tick, with no fee and the one bill, and `picked` says whether it is ticked.
  const merge = { baseCents: 18900, addOnCents: 5000, totalCents: 23900, pays: 'every 4 weeks', nextBillOn: '2099-01-19', shape: 'membership' };
  const answer = (body: any) => { const on = (body.upgrade || {}).mergeAddOn === true; return adp(body, { kind: 'merge', merge: { ...merge, picked: on }, fee: feeOf(34900, {}, 0, 'merge'),
    tuition: { rule: 'merge', standardCents: 18900, addCents: 5000, newCents: 23900, pays: 'every 4 weeks', cadence: 'every_4_weeks', agreed: false },
    promo: { offered: false, whyNot: 'kind' } }, { otherMemberships: [ADD_ON], amountCents: 23900, pays: 'every 4 weeks' }); };
  const page = await profile(body => ok(body.preview ? answer(body) : saved(null, { amountCents: 23900, willEnd: [{ membershipId: 'ms2', planName: 'ADP Add-On', endsOn: START }] })));
  await toStep(page);
  assert.match(page.text(), /Ana has two bills\. Standard is \$189\.00 and the ADP add-on is \$50\.00\. Both are every 4 weeks and both are due on Jan 19, 2099\./);
  assert.match(page.text(), /Put them on one bill of \$239\.00 every 4 weeks The family pays the same total on the same day\. No fee is charged for this\./);
  assert.doesNotMatch(page.html(), /data-key="(up-merge|end)"[^>]* checked/, 'nothing is ticked for them');
  assert.doesNotMatch(page.text(), /Upgrade fee is|When do we charge|\$349\.00/, 'no fee is shown before the tick either');
  // Without the tick nothing is sent to save.
  await page.set('up-agreed', true);
  const asked = page.sent.length;
  await page.click('pc-save');
  assert.equal(page.sent.length, asked);
  assert.match(page.text(), /Tick the box to put the two bills on one\. Or go back\./);
  await page.set('up-merge', true);
  assert.deepEqual([page.last().upgrade.mergeAddOn, page.last().alsoEnd], [true, ['ms2']]);
  assert.match(page.html(), /data-key="end" data-id="ms2" checked/);
  assert.doesNotMatch(page.text(), /Upgrade fee is|When do we charge|New tuition is/);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual([page.last().expectedCents, page.last().alsoEnd, page.last().upgrade], [23900, ['ms2'], { feeWhen: 'now', keepOldBills: 0, mergeAddOn: true, agreed: true, expectedFeeCents: 0 }]);
  assert.match(page.text(), /Saved\. Ana moves to Athlete Development Program on Feb 10, 2099\. ADP Add-On ends on Feb 10, 2099\. Nothing was charged\./);
  // Taking the tick off takes the end of the add-on off with it.
  const back = await profile(body => ok(answer(body)));
  await toStep(back);
  await back.set('up-merge', true);
  await back.set('up-merge', false);
  assert.deepEqual([back.last().upgrade.mergeAddOn, back.last().alsoEnd], [undefined, undefined]);
});

test('a manager can type the agreed price in the step, and the front desk has no price box', async () => {
  const page = await profile(body => ok(body.preview ? adp(body) : saved()));
  await toStep(page);
  await page.set('price', 'much');
  assert.match(page.text(), /Enter the agreed price like 120 or 120\.50\./);
  assert.equal(page.sent.length, 1);
  // A family promised plus $50: 19900 plus 5000 is 24900, typed by a manager.
  await page.set('price', '249');
  assert.equal(page.last().amountCents, 24900);
  assert.match(page.text(), /Agreed price is \$249\.00 a month\. A manager typed this price\./);
  assert.doesNotMatch(page.text(), /New tuition is/);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual([page.last().amountCents, page.last().expectedCents], [24900, 24900]);
  const desk = await profile(body => ok(adp(body)), {}, false);
  await toStep(desk);
  assert.match(desk.text(), /New tuition is \$259\.00 a month\./);
  assert.doesNotMatch(desk.html(), /id="pc-price"/);
});

test('the round 1 safety questions stay in the step: a waiting change, a shared membership, another membership', async () => {
  const students = [{ memberId: 'a1', name: 'Ana Alder' }, { memberId: 'b2', name: 'Ben Alder' }];
  const page = await profile(body => ok(body.preview ? adp(body, {}, { waitingChange: WAITS, shared: true, students, otherMemberships: [ADD_ON], movesSchool: true, toLocationId: 'verona', gymdeskCollects: true }) : saved()));
  await toStep(page);
  assert.match(page.text(), /A change to ADP at \$259\.00 a month is already saved for Mar 1, 2099, by lee@example\.test\. This new change takes its place\./);
  assert.match(page.text(), /Ana Alder and Ben Alder share this membership and its one bill\. This change is for all of them\./);
  assert.match(page.text(), /They have another membership too\./);
  assert.match(page.text(), /This moves the student and the bill from Waunakee to Verona\./);
  assert.match(page.text(), /The CRM does not collect the next payment yet\./);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.match(page.text(), /Tick the box to replace the change that is already saved\. Or go back\./);
  await page.set('replace', true);
  await page.click('pc-save');
  assert.match(page.text(), /Tick the box to change it for every student named\. Or go back\./);
  await page.set('shared', true);
  assert.equal(page.sent.every(body => body.preview === true), true);
  // Ticking the end of the other membership is a new question to the server, so the family is asked again.
  await page.set('end', true, 'ms2');
  assert.deepEqual(page.last().alsoEnd, ['ms2']);
  assert.match(page.html(), /data-key="replace" checked/);
  assert.match(page.html(), /data-key="shared" checked/);
  assert.doesNotMatch(page.html(), /data-key="up-agreed" checked/);
  await page.set('up-agreed', true);
  await page.click('pc-save');
  const sent = page.last();
  assert.deepEqual([sent.preview, sent.replaceWaiting, sent.confirmStudents, sent.alsoEnd, sent.upgrade.agreed], [undefined, 't9', ['a1', 'b2'], ['ms2'], true]);
});

test('a stop from the server is shown as it comes, and a stopped save reads the amounts again', async () => {
  // Before the step: Tiger Leaders at DeForest, Legacy for the front desk, a prepaid student.
  for (const [code, words] of [['upgrade_not_here', 'Tiger Leaders is not offered at DeForest.'], ['upgrade_manager_only', 'Legacy is by invitation. A manager starts a Legacy upgrade.'],
    ['prepaid_ask_manager', 'This student is prepaid. Ask a manager to make this change.'], ['prepaid_ask_owner', 'This student is prepaid. Ask an owner how this upgrade is paid.']]) {
    const page = await profile(() => stop(code, words));
    await toStep(page);
    assert.ok(page.text().includes(words), code);
    assert.match(page.html(), /id="pc-planId"/, 'the form stays open');
    assert.doesNotMatch(page.html(), /data-act="pc-save"/);
  }
  // The fee changed between the look and the save: 409 changed. Nothing was saved, the new amount is read, and the yes is asked again.
  let feeNow = 34900;
  const changed = 'The amounts changed since you looked. Check them again. Nothing was saved.';
  const page = await profile(body => (body.preview ? ok(adp(body, { fee: feeOf(feeNow, body.upgrade) })) : stop('changed', changed)));
  await toStep(page);
  await page.set('up-agreed', true);
  feeNow = 29900;
  await page.click('pc-save');
  assert.deepEqual(page.sent.map(body => body.preview === true), [true, false, true], 'the save, then one more look');
  assert.equal(page.sent[1].upgrade.expectedFeeCents, 34900);
  assert.match(page.text(), /The amounts changed since you looked\. Check them again\. Nothing was saved\./);
  assert.match(page.text(), /Upgrade fee is \$299\.00\./);
  assert.match(page.html(), /<strong>Upgrade<\/strong>/, 'the step stays open');
  assert.doesNotMatch(page.html(), /data-key="up-agreed" checked/);
  assert.match(page.saveButton(), /disabled/);
  assert.doesNotMatch(page.text(), /Saved\./);

  // An answer that never came is never called saved.
  const lost = await profile(body => (body.preview ? ok(adp(body)) : 'lost'));
  await toStep(lost);
  await lost.set('up-agreed', true);
  await lost.click('pc-save');
  assert.match(lost.text(), /No answer came back, so this may have been saved\. Check the membership on this profile before you try again\./);
  assert.doesNotMatch(lost.text(), /Saved\./);
  // A page from before this round is told to reload by the server. The step shows it.
  const old = await profile(body => (body.preview ? ok(adp(body)) : stop('upgrade_choices_required', 'Reload the page. This change needs the upgrade step. Nothing was saved.')));
  await toStep(old);
  await old.set('up-agreed', true);
  await old.click('pc-save');
  assert.match(old.text(), /Reload the page\. This change needs the upgrade step\. Nothing was saved\./);
  // A warning the server adds is shown as it comes.
  const warned = await profile(body => ok(adp(body, { warnings: [{ code: 'note', message: 'A made up warning <b>.' }] })));
  await toStep(warned);
  assert.match(warned.html(), /<p class="note">A made up warning &lt;b&gt;\.<\/p>/);
});

test('an answer for an older choice never replaces the newer one, and Back starts the question again', async () => {
  let hold: ((reply: Reply) => void) | null = null;
  const page = await profile(body => {
    const off = (body.upgrade || {}).feeDiscountCents || 0;
    if (off === 5000) return new Promise<Reply>(resolve => { hold = resolve; });
    return ok(adp(body));
  });
  await toStep(page);
  await page.set('up-fee', '5000');
  assert.match(page.html(), /data-act="pc-save" disabled>Checking…<\/button>/);
  await page.set('up-fee', '10000');
  assert.match(page.text(), /Fee after the promotion is \$249\.00\./);
  hold!(ok(adp({ effectiveOn: START, upgrade: { feeDiscountCents: 5000 } })));
  await page.settle();
  assert.match(page.text(), /Fee after the promotion is \$249\.00\./, 'the late answer is dropped');
  assert.doesNotMatch(page.text(), /\$299\.00/);
  // Back, then Next: the choices are asked from the start, and no upgrade object is sent with the first question.
  await page.click('pc-back');
  assert.match(page.html(), /id="pc-planId"/);
  await page.click('pc-next');
  assert.equal('upgrade' in page.last(), false);
  assert.match(page.html(), /data-key="up-fee" value="0" checked/);
  // A change that is no longer an upgrade goes back to the round 1 question.
  const plain = await profile(body => ok(body.upgrade ? PLAIN : adp(body)));
  await toStep(plain);
  await plain.set('up-when', 'start');
  assert.match(plain.html(), /<strong>Change to ADP\?<\/strong>/);
  assert.match(plain.html(), /data-act="pc-save">Yes, change it</);
});

test('the step has no confirm or alert, and its sentences have no dashes and no semicolons', async () => {
  const source = readFileSync(new URL('../ui/plan-change.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(confirm|alert)\(/);
  const page = await profile(body => ok(adp(body, { year: yearOf(body.upgrade || {}, 25900, 12, 264180), prepaid: prepaidOf(body.upgrade), merge: { baseCents: 18900, addOnCents: 5000, totalCents: 23900, pays: 'a month', nextBillOn: '2099-02-15', shape: 'bill' } })));
  await toStep(page);
  await page.set('up-fee', '5000');
  await page.set('up-rhythm', 'monthly');
  const words = page.card().replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(words, /[;—–]| - /);
  assert.doesNotMatch(page.card(), /background(-color)?:/, 'no coloured panel is added');
  for (const input of page.card().match(/<input type="(checkbox|radio)"[^>]*>/g) || []) assert.match(input, /width:24px;height:24px/, 'a box big enough for a finger');
  assert.equal((page.card().match(/min-height:44px/g) || []).length >= 10, true);
});

/* ── round 2 review ── */

test('the step says why there is no new fee, why a promotion is not offered on a hold, and shows what the server warns about', async () => {
  // A fee from an earlier upgrade is still open.
  const open = await profile(body => ok(adp(body, { fee: feeOf(34900, {}, 0, 'already_open') })));
  await toStep(open);
  assert.match(open.text(), /No new upgrade fee\. An upgrade fee from before is still open under Upgrade payments\./);
  assert.doesNotMatch(open.text(), /Upgrade fee is|When do we charge/);
  // The add-on bills did not match and a manager typed the price: no fee, and no clean-up box.
  const typed = await profile(body => ok(adp({ ...body, amountCents: 25900 }, { kind: 'merge', merge: null, fee: feeOf(34900, {}, 0, 'merge'), promo: { offered: false, whyNot: 'kind' } })));
  await toStep(typed);
  assert.match(typed.text(), /No upgrade fee\. Ana already has the ADP add-on\./);
  assert.doesNotMatch(typed.html(), /data-key="up-merge"/);
  // A bill paused for a hold.
  const held = await profile(body => ok(adp(body, { promo: { offered: false, whyNot: 'hold', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: null }, year: { offered: false, whyNot: 'hold' } })));
  await toStep(held);
  assert.match(held.text(), /This bill is paused for a hold\. The tuition promotion is not offered here\. Ask an owner\./);
  assert.match(held.text(), /This bill is paused for a hold\. Paid in full is not offered here\. Ask an owner\./);
  assert.doesNotMatch(held.html(), /data-key="up-keep"|data-key="up-year"/);
  // A membership fee was taken at the register.
  const told = 'A membership fee of $349.00 was paid at the register on Feb 8, 2099. If that was this upgrade fee, do not charge it again. Ask an owner to mark the fee as paid another way.';
  const warned = await profile(body => ok(adp(body, { warnings: [{ code: 'fee_at_register', message: told }] })));
  await toStep(warned);
  assert.ok(warned.text().includes(told));
});

// ---------------------------------------------------------------------------
// Dated promotions (the upgrade_promos switch). The server sends `promos` only while it is on.
// ---------------------------------------------------------------------------

const SPRING = { id: 'pr1', name: 'Spring open house', feeOffCents: 20000, monthsOff: 1, endsOn: null, words: '$200.00 off the upgrade fee and the old price for up to 1 more bill, for ADP. Ongoing, with no end date.' };
const FEE_ONLY = { id: 'pr2', name: 'Buddy week', feeOffCents: 5000, monthsOff: 0, endsOn: '2099-03-01', words: '$50.00 off the upgrade fee, for ADP. Through Mar 1, 2099.' };
/** ADP as the server answers it with dated promotions on: the amounts come from the promotion that is picked. */
function adpWithPromos(body: any, list = [SPRING, FEE_ONLY]) {
  const up = body.upgrade || {};
  const picked = list.find(promo => promo.id === up.promoId) || null;
  const mostKeep = picked ? picked.monthsOff : 0;
  const fee = feeOf(34900, picked ? { ...up, feeDiscountCents: picked.feeOffCents, feeDiscountNote: picked.name } : up);
  const promo = mostKeep ? { ...promoOf(up), mostKeep } : { offered: false, whyNot: 'no_promo', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: '2099-02-15', mostKeep: 0 };
  return adp(body, { fee, promo, promos: list, promoId: picked ? picked.id : null });
}

test('a promotion that is running is picked by its id, and the old price for more bills is offered only as far as it gives', async () => {
  const page = await profile(body => ok(body.preview ? adpWithPromos(body) : saved({ dueOn: TODAY, canTake: false, why: 'role', amountCents: 14900 })));
  await toStep(page);
  assert.match(page.text(), /Is a promotion running\? No promotion Spring open house\. \$200\.00 off the upgrade fee and the old price for up to 1 more bill, for ADP\. Ongoing, with no end date\. Buddy week\. \$50\.00 off the upgrade fee, for ADP\. Through Mar 1, 2099\./);
  assert.match(page.html(), /data-key="up-promo" value="" checked/);
  // No promotion is picked: money off by hand is still there, and no bill keeps the old price.
  assert.match(page.html(), /data-key="up-fee"/);
  assert.doesNotMatch(page.html(), /data-key="up-keep"/);

  await page.set('up-agreed', true);
  await page.set('up-promo', 'pr1');
  // Only the id goes. No amount and no name is sent for a promotion.
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, promoId: 'pr1' });
  assert.equal(page.last().preview, true);
  assert.match(page.html(), /data-key="up-promo" value="pr1" checked/);
  assert.match(page.text(), /Fee after the promotion is \$149\.00\./);
  assert.doesNotMatch(page.html(), /data-key="up-fee"|data-key="up-feeNote"/, 'a promotion takes the place of money off by hand');
  assert.match(page.html(), /data-key="up-keep" value="1"/);
  assert.doesNotMatch(page.html(), /data-key="up-keep" value="2"/, 'this promotion gives one bill at most');
  assert.doesNotMatch(page.html(), /data-key="up-agreed" checked/, 'the amounts are new, so the family is asked again');

  await page.set('up-keep', '1');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 1, promoId: 'pr1' });
  assert.match(page.text(), /The bill on Feb 15, 2099 stays \$199\.00\. The new price starts with the bill on Mar 15, 2099\./);

  // Another promotion has no bill at the old price, so the one that was picked is taken back off.
  await page.set('up-promo', 'pr2');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0, promoId: 'pr2' });
  assert.match(page.text(), /Fee after the promotion is \$299\.00\./);
  assert.doesNotMatch(page.html(), /data-key="up-keep"/);

  await page.set('up-promo', 'pr1');
  await page.set('up-keep', '1');
  await page.set('up-agreed', true);
  await page.click('pc-save');
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 1, promoId: 'pr1', agreed: true, expectedFeeCents: 14900 });
  assert.equal(page.last().preview, undefined);

  // Back to no promotion: by hand again, and nothing of the promotion is sent.
  const back = await profile(body => ok(adpWithPromos(body)));
  await toStep(back);
  await back.set('up-promo', 'pr1');
  await back.set('up-promo', '');
  assert.deepEqual(back.last().upgrade, { feeWhen: 'now', keepOldBills: 0 });
  assert.match(back.html(), /data-key="up-fee"/);
  // An id the server did not list is never sent.
  await back.set('up-promo', 'made-up');
  assert.deepEqual(back.last().upgrade, { feeWhen: 'now', keepOldBills: 0 });
});

test('a promotion that ended while the step was open is taken off, and the server\'s words stay on screen', async () => {
  let ended = false;
  const page = await profile(body => {
    if (ended && body.upgrade && body.upgrade.promoId) return stop('promo_gone', 'That promotion is not running today. Pick again. Nothing was saved.');
    return ok(body.preview ? adpWithPromos(body, ended ? [FEE_ONLY] : [SPRING, FEE_ONLY]) : saved());
  });
  await toStep(page);
  await page.set('up-promo', 'pr1');
  await page.set('up-agreed', true);
  ended = true;
  await page.click('pc-save');
  assert.equal(page.sent[page.sent.length - 2].upgrade.promoId, 'pr1');
  // The amounts are read again with no promotion, and the promotion that ended is not in the list any more.
  assert.deepEqual(page.last().upgrade, { feeWhen: 'now', keepOldBills: 0 });
  assert.equal(page.last().preview, true);
  assert.doesNotMatch(page.text(), /Spring open house/);
  assert.match(page.html(), /data-key="up-promo" value="" checked/);
  assert.doesNotMatch(page.html(), /data-key="up-agreed" checked/);
  assert.doesNotMatch(page.text(), /Fee after the promotion/);
});

test('an owner-only fee says by hand when promotions are listed, and a fee that is already paid still offers the bills', async () => {
  const LEGACY_PROMO = { id: 'pr3', name: 'Invitation', feeOffCents: 5000, monthsOff: 0, endsOn: null, words: '$50.00 off the upgrade fee, for Legacy. Ongoing, with no end date.' };
  const lead = await profile(body => ok(adp(body, { kind: 'legacy', programName: 'Legacy Training Team', fee: feeOf(20000, body.upgrade?.promoId ? { feeDiscountCents: 5000, feeDiscountNote: 'Invitation' } : {}, 0),
    promo: { offered: false, whyNot: 'kind', keepOldBills: 0, oldCents: 19900, keptDates: [], firstNewBillOn: '2099-02-15', mostKeep: 0 }, promos: [LEGACY_PROMO], promoId: body.upgrade?.promoId || null })));
  await toStep(lead);
  assert.match(lead.text(), /Only an owner can take money off this fee by hand\./);
  await lead.set('up-promo', 'pr3');
  assert.match(lead.text(), /Fee after the promotion is \$150\.00\./);
  assert.doesNotMatch(lead.text(), /Only an owner can take money off this fee/);
});

test('only an owner is offered the price box where the upgrade has a set price', async () => {
  const told = 'Only an owner sets another price for an upgrade.';
  const box = /data-key="price"/;
  // A manager: the server says this login is not an owner.
  const manager = await profile(body => ok(adp(body)), {}, true, { canSetLegacyPrice: false });
  await toStep(manager);
  assert.match(manager.text(), /New tuition is \$259\.00 a month\. That is \$199\.00 plus \$60\.00\./);
  assert.doesNotMatch(manager.card(), box);
  assert.ok(manager.text().includes(told));
  // The front desk never had the box, and is not told about it.
  const desk = await profile(body => ok(adp(body)), {}, false, { canSetLegacyPrice: false });
  await toStep(desk);
  assert.doesNotMatch(desk.card(), box);
  assert.equal(desk.text().includes(told), false);
  // An owner, and a server from before the rule, which does not say who is an owner.
  for (const more of [{ canSetLegacyPrice: true }, {}]) {
    const page = await profile(body => ok(adp(body)), {}, true, more);
    await toStep(page);
    assert.match(page.card(), box);
    assert.equal(page.text().includes(told), false);
  }
  // Where a manager typed the price because there was no set one, the box stays so the price can still be changed.
  const typed = await profile(body => ok(adp({ ...body, amountCents: 24900 })), {}, true, { canSetLegacyPrice: false });
  await toStep(typed);
  assert.match(typed.card(), box);
});
