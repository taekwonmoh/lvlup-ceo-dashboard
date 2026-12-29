/**
 * The Upgrade payments card on a live profile, the list of upgrade payments to take, and step downs to finish, against a stubbed API.
 * Invented people and prices. The page sends no amount, no category and no key: the stub's answers are the only money here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANA, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const MEMBERSHIP = { id: 'ms1', locationId: 'waunakee', status: 'active', planId: 'adp', planName: 'ADP', withNames: '', changeOn: null, changeTo: '', canChange: true };
const FEE = { dueId: 'd1', upgradeId: 'u1', kind: 'fee', label: 'Upgrade fee', seq: 1, of: 1, dueOn: '2099-02-10', late: false, amountCents: 34900, state: 'due', coversFrom: null, coversThrough: null, paidOn: null, invoiceNumber: null, canTake: true, why: '' };
const YEAR = { ...FEE, dueId: 'd2', kind: 'year', label: 'Year paid in full', amountCents: 264180, coversFrom: '2099-02-15', coversThrough: '2100-02-14' };
const upgrade = (dues: object[], more: Record<string, unknown> = {}) => ({
  upgradeId: 'u1', membershipId: 'ms1', memberId: ANA, memberName: 'Ana Alder', locationId: 'waunakee', kind: 'adp', programName: 'Athlete Development Program', state: 'waiting', startOn: '2099-02-10', accessOn: '2099-02-10', transferId: 't1',
  standardCents: 19900, addCents: 6000, newCents: 25900, pays: 'a month', agreed: false, keepOldBills: 0, fee: { listCents: 34900, discountCents: 0, dueCents: 34900, discountNote: '', canChangeDiscount: false }, prepaid: null, dues, createdBy: 'kim@example.test', createdAt: '2026-12-28T15:00:00Z', ...more,
});
/** The school's card fee of 2.90%: 34900 and 1012 is 35912. The bank fee of 0.80%: 34900 and 279 is 35179. */
const CARD = { enabled: true, charged: false, methodLabel: 'Visa 1111', priced: { listCents: 34900, feeCents: 1012, totalCents: 35912, method: 'card' } };
const BANK = { enabled: true, charged: false, methodLabel: 'Checking 2222', priced: { listCents: 34900, feeCents: 279, totalCents: 35179, method: 'bank' } };
const OWNER = { role: 'admin', platformRole: 'owner', allSchools: true, canFinance: true, access: { revenue: true, billing: true, pos: true, messaging: true, events: true, settings: true } };
const refuse = (status: number, code: string, message: string, more: Record<string, unknown> = {}): Reply => ({ status, body: { error: { code, message }, charged: false, ...more } });

type Sent = { path: string; body: any };
type Setup = { flow?: object | null; take?: (body: any, path: string) => Reply | 'lost'; post?: (path: string, body: any) => Reply | undefined; methods?: object[]; me?: object; canSetPrice?: boolean; due?: Reply; hash?: string; without?: boolean };
async function desk(setup: Setup = {}) {
  const sent: Sent[] = [];
  let flow = setup.flow === undefined ? { upgrades: [upgrade([FEE])] } : setup.flow;
  const page = bootDesk(setup.hash || '#members', (path, body, method = 'GET') => {
    if (method !== 'GET' && path !== '/v1/me/prefs') sent.push({ path, body });
    if (/^\/v1\/upgrades\/[^/]+\/dues\/[^/]+\/take$/.test(path) && method === 'POST') {
      const reply = (setup.take || (() => ok(body.quote ? CARD : { ...CARD, charged: true })))(body, path);
      if (reply === 'lost') throw new TypeError('no answer');
      return reply;
    }
    const special = method === 'POST' && setup.post ? setup.post(path, body) : undefined;
    if (special) return special;
    if (path === '/v1/upgrades/due') return setup.due || { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
    if (path.endsWith('/upgrade-year')) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
    if (path === '/v1/payment-methods' && setup.methods) return ok({ methods: setup.methods });
    if (path === '/v1/enroll/plans') return ok({ plans: [{ planId: 'p4', group: 'Standard', name: 'Standard', offered: true, amountCents: 19900, pays: 'a month' }], canSeeOld: false });
    if (path === '/v1/staff/me' || path === '/v1/me') return ok({ ...(full(path).body as object), access: { revenue: false, billing: true, pos: true, messaging: true }, ...(setup.me || {}) });
    const reply = full(path) as { status: number; body: any };
    return path === '/v1/desk/members/' + ANA ? ok({ ...reply.body, memberships: [MEMBERSHIP], canSetPrice: setup.canSetPrice === true, ...(flow ? { upgradeFlow: flow } : {}) }) : reply;
  }, 1280);
  if (setup.without) (page.context as any).CrmUpgradeDesk = undefined;
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}, checked?: boolean) => { page.click(act, attrs, checked); await page.settle(); };
  if (!setup.hash) await click('open', { 'data-id': ANA });
  const text = () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  /** The Upgrade payments card, or nothing. */
  const card = () => {
    const html = page.html();
    const from = html.indexOf('<div class="card plan-build"><div class="meta">Upgrade payments</div>');
    if (from < 0) return '';
    let depth = 0;
    for (const tag of html.slice(from).matchAll(/<(\/?)div\b[^>]*>/g)) {
      depth += tag[1] ? -1 : 1;
      if (!depth) return html.slice(from, from + tag.index! + tag[0].length);
    }
    return html.slice(from);
  };
  const words = () => card().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  /** A tap on a button of the card that is really there, with everything it carries. */
  const tap = async (act: string, says = '') => {
    const found = [...page.html().matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].filter(([, attrs, inside]) => attrs.includes(`data-act="${act}"`) && inside.includes(says) && !/ disabled/.test(attrs))[0];
    if (!found) throw new Error(`no ${act} button says ${says}`);
    await click(act, Object.fromEntries([...found[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(row => [row[1], row[2]])));
  };
  return { ...page, sent, click, tap, text, card, words, setFlow: (next: object | null) => { flow = next; }, takes: () => sent.filter(row => row.path.endsWith('/take')), closes: () => sent.filter(row => row.path.endsWith('/close')) };
}

test('with the switch off there is no card, no question to the server, and the profile is the page it was without this file', async () => {
  const off = await desk({ flow: null });
  assert.equal(off.card(), '');
  assert.doesNotMatch(off.html(), /Upgrade payments|data-act="ud-/);
  assert.equal(off.paths().some(path => path.startsWith('/v1/upgrades') || path.endsWith('/upgrade-year')), false, 'nothing is asked about upgrades');
  const without = await desk({ flow: null, without: true });
  assert.equal(off.html(), without.html(), 'the whole page is the same with the file and without it');
  // Payments to fix: a server with the switch off answers 404, and nothing is drawn.
  const fix = await desk({ hash: '#failed-payments' });
  assert.match(fix.html(), /<h1>Payments to fix<\/h1>/);
  assert.equal(fix.count('/v1/upgrades/due'), 1);
  assert.doesNotMatch(fix.html(), /Upgrade payments to take|Step downs to finish|data-act="ud-/);
  const fixWithout = await desk({ hash: '#failed-payments', without: true });
  assert.equal(fix.html(), fixWithout.html());
});

test('the fee is priced first, shows the amount, the card fee and the total, and the press sends only who pays and that total', async () => {
  const page = await desk();
  assert.match(page.words(), /Upgrade payments Athlete Development Program Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. Charge fee/);
  assert.equal(page.sent.length, 0, 'drawing the card charges and asks nothing');
  await page.tap('ud-take', 'Charge fee');
  assert.deepEqual(page.takes(), [{ path: '/v1/upgrades/u1/dues/d1/take', body: { quote: true, paymentMethodId: 'pm1' } }]);
  // 34900 plus a card fee of 1012 is 35912.
  assert.match(page.words(), /Amount \$349\.00 Card fee \$10\.12 Total \$359\.12 This charges Visa 1111\. Charge \$359\.12 Not now/);
  await page.tap('ud-send', 'Charge $359.12');
  assert.deepEqual(page.takes()[1], { path: '/v1/upgrades/u1/dues/d1/take', body: { paymentMethodId: 'pm1', expectedTotalCents: 35912 } });
  assert.match(page.text(), /Charged \$359\.12 to Visa 1111\./);
  assert.equal(page.count('/v1/desk/members/' + ANA), 2, 'the profile is read again');
  for (const row of page.sent) for (const key of Object.keys(row.body || {})) assert.ok(!/amount|category|key|description|location|member/i.test(key), key + ' is never sent');

  // Not now sends nothing more.
  const later = await desk();
  await later.tap('ud-take', 'Charge fee');
  await later.tap('ud-close', 'Not now');
  assert.equal(later.takes().length, 1);
  assert.match(later.words(), /Due Feb 10, 2099\. Charge fee$/);
});

test('a bank account shows the bank fee, and a family with two saved ways to pay is asked which', async () => {
  const methods = [{ id: 'pm1', label: 'Visa 1111', isDefault: true }, { id: 'pm2', label: 'Checking 2222', isDefault: false }];
  const page = await desk({ methods, take: body => ok(body.quote ? (body.paymentMethodId === 'pm2' ? BANK : CARD) : { ...BANK, charged: true }) });
  await page.tap('ud-take', 'Charge fee');
  assert.equal(page.takes().length, 0, 'nothing is priced until one is picked');
  assert.match(page.words(), /Visa 1111 Checking 2222 Not now/);
  await page.tap('ud-method', 'Checking 2222');
  assert.deepEqual(page.takes()[0].body, { quote: true, paymentMethodId: 'pm2' });
  // 34900 plus a bank fee of 279 is 35179.
  assert.match(page.words(), /Amount \$349\.00 Bank fee \$2\.79 Total \$351\.79 This charges Checking 2222\. Charge \$351\.79/);
  await page.tap('ud-send', 'Charge $351.79');
  assert.deepEqual(page.takes()[1].body, { paymentMethodId: 'pm2', expectedTotalCents: 35179 });
  assert.match(page.text(), /Charged \$351\.79 to Checking 2222\./);

  const none = await desk({ methods: [] });
  await none.tap('ud-take', 'Charge fee');
  assert.equal(none.sent.length, 0);
  assert.match(none.words(), /No card or bank account is saved for this family\. Add one first\./);
});

test('charging turned off, a decline and an unclear answer each say what happened, and never say charged', async () => {
  const off = await desk({ take: body => ok(body.quote ? { ...CARD, enabled: false } : { ...CARD, enabled: false, charged: false }) });
  await off.tap('ud-take', 'Charge fee');
  await off.tap('ud-send', 'Charge $359.12');
  assert.match(off.words(), /Card charging is turned off\. Nothing was charged\./);
  assert.doesNotMatch(off.text(), /Charged \$/);

  const declined = await desk({ take: body => (body.quote ? ok(CARD) : refuse(402, 'charge_declined', 'Visa 1111 was not charged. The card was declined.')) });
  await declined.tap('ud-take', 'Charge fee');
  await declined.tap('ud-send', 'Charge $359.12');
  assert.match(declined.words(), /Visa 1111 was not charged\. The card was declined\. Charge fee/);
  assert.doesNotMatch(declined.text(), /Charged \$|Look it up under Charges/);

  // Nobody knows whether it went through. The server holds the payment as charging, and the row offers Check again.
  const unclear = await desk({ take: body => (body.quote ? ok(CARD) : refuse(502, 'charge_unconfirmed', 'Authorize.net did not confirm this charge to Visa 1111.')) });
  await unclear.tap('ud-take', 'Charge fee');
  unclear.setFlow({ upgrades: [upgrade([{ ...FEE, state: 'charging' }])] });
  await unclear.tap('ud-send', 'Charge $359.12');
  assert.match(unclear.words(), /Authorize\.net did not confirm this charge to Visa 1111\. Look it up under Charges to check\. Then press Check again\. Check again$/);
  assert.doesNotMatch(unclear.card(), /data-act="ud-(paid|not-owed|promo)"|Charge fee/, 'a payment that may have gone through is not closed by hand here');
  await unclear.tap('ud-take', 'Check again');
  assert.deepEqual(unclear.takes()[2].body, { quote: true, paymentMethodId: 'pm1' });
  assert.match(unclear.words(), /Total \$359\.12 This charges Visa 1111\. Check again Not now/);
  await unclear.tap('ud-send', 'Check again');
  assert.deepEqual(unclear.takes()[3].body, { paymentMethodId: 'pm1', expectedTotalCents: 35912 });

  // A lost answer is treated the same way.
  const lost = await desk({ take: body => (body.quote ? ok(CARD) : 'lost') });
  await lost.tap('ud-take', 'Charge fee');
  await lost.tap('ud-send', 'Charge $359.12');
  assert.match(lost.words(), /Look it up under Charges to check\. Then press Check again\./);
  assert.doesNotMatch(lost.text(), /Charged \$/);
  // A payment found charging when the profile opens says so before anybody taps.
  const found = await desk({ flow: { upgrades: [upgrade([{ ...FEE, state: 'charging' }])] } });
  assert.match(found.words(), /Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. Look it up under Charges to check\. Then press Check again\. Check again$/);
});

test('an earlier charge that looks the same is charged again only from a button that says somebody checked', async () => {
  let answer: Reply = refuse(409, 'earlier_charge_unclear', 'An earlier charge of $359.12 has no answer yet. Nothing was charged this time.', { earlierInvoice: 'onefirst' });
  const page = await desk({ take: body => (body.quote ? ok(CARD) : answer) });
  await page.tap('ud-take', 'Charge fee');
  await page.tap('ud-send', 'Charge $359.12');
  assert.equal(page.takes()[1].body.checkedInvoice, undefined);
  assert.match(page.words(), /An earlier charge of \$359\.12 has no answer yet\. Nothing was charged this time\. We checked\. Charge \$359\.12 again/);
  answer = refuse(402, 'charge_declined', 'Visa 1111 was not charged.');
  await page.tap('ud-send', 'We checked.');
  assert.deepEqual(page.takes()[2].body, { paymentMethodId: 'pm1', expectedTotalCents: 35912, checkedInvoice: 'onefirst' });
  await page.tap('ud-take', 'Charge fee');
  await page.tap('ud-send', 'Charge $359.12');
  assert.equal(page.takes()[4].body.checkedInvoice, undefined, 'it is not remembered');
});

test('a login that cannot charge is told who can, and each payment that is not ready says why', async () => {
  const show = async (due: object) => (await desk({ flow: { upgrades: [upgrade([due])] } }));
  const role = await show({ ...FEE, canTake: false, why: 'role' });
  assert.match(role.words(), /Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. A school lead or an owner charges this\.$/);
  assert.doesNotMatch(role.card(), /data-act="ud-/);
  await role.click('ud-take', { 'data-up': 'u1', 'data-id': 'd1', 'data-member': ANA });
  assert.equal(role.sent.length, 0, 'a tap that is not offered asks nothing');
  assert.match((await show({ ...FEE, canTake: false, why: 'not_yet', kind: 'prepaid_extra', label: 'Upgrade extra 2 of 6', seq: 2, of: 6, amountCents: 6000, dueOn: '2099-04-01' })).words(), /Upgrade extra 2 of 6\. \$60\.00\. Due Apr 1, 2099\. This is due on Apr 1, 2099\.$/);
  const early = await show({ ...YEAR, canTake: false, why: 'year_too_early' });
  assert.match(early.words(), /Year paid in full\. \$2,641\.80\. Due Feb 10, 2099\. This covers the bills from Feb 15, 2099 through Feb 14, 2100\. A bill at the old price is due first\. Take the year payment after that bill\.$/);
  assert.match((await show({ ...YEAR, canTake: false, why: 'year_out_of_date' })).words(), /The bill for Feb 15, 2099 was already charged\. This year payment is out of date\. Ask an owner\.$/);
  assert.match((await show({ ...FEE, late: true })).words(), /Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. Late\. Charge fee$/);
  // The buttons name what they charge.
  const year = await show(YEAR);
  assert.match(year.words(), /This covers the bills from Feb 15, 2099 through Feb 14, 2100\. Charge the year$/);
  assert.match((await show({ ...FEE, kind: 'prepaid_lump', label: 'Rest of the prepaid year', amountCents: 30600 })).words(), /Rest of the prepaid year\. \$306\.00\. Due Feb 10, 2099\. Charge$/);
  // The background check is a reminder. It has no charge button for anybody.
  const check = { ...FEE, dueId: 'd3', kind: 'background_check', label: 'Background check', amountCents: 5000, canTake: false, why: 'reminder' };
  const reminder = await show(check);
  assert.match(reminder.words(), /Background check\. \$50\.00\. Due Feb 10, 2099\. It is not charged here\.$/);
  assert.doesNotMatch(reminder.card(), /data-act="ud-/);
  // Payments that are closed say how.
  const closed = await show({ ...FEE, state: 'paid', paidOn: '2099-02-11' });
  assert.match(closed.words(), /Upgrade fee\. \$349\.00\. Paid on Feb 11, 2099\.$/);
  assert.match((await show({ ...FEE, state: 'paid_elsewhere' })).words(), /Upgrade fee\. \$349\.00\. Paid another way\.$/);
  assert.match((await show({ ...FEE, state: 'not_owed' })).words(), /Upgrade fee\. \$349\.00\. Not owed\.$/);
  assert.match((await show({ ...check, state: 'paid_elsewhere' })).words(), /Background check\. \$50\.00\. Done\.$/);
  assert.doesNotMatch(closed.card(), /data-act="ud-/);
  assert.equal((await show({ ...FEE, state: 'cancelled' })).card(), '', 'a cancelled payment is not shown');
  assert.equal((await desk({ flow: { upgrades: [] } })).card(), '');
});

test('only an owner closes a payment by hand, with a note, and a manager marks the background check done', async () => {
  const check = { ...FEE, dueId: 'd3', kind: 'background_check', label: 'Background check', amountCents: 5000, canTake: false, why: 'reminder' };
  const lead = await desk({ flow: { upgrades: [upgrade([FEE, check])] } });
  assert.doesNotMatch(lead.card(), /Paid another way|Not owed|Mark done/);
  const owner = await desk({ me: OWNER, canSetPrice: true, flow: { upgrades: [upgrade([FEE, check])] }, post: path => (path.endsWith('/close') ? ok({ closed: true }) : undefined) });
  assert.match(owner.words(), /Charge fee Paid another way Not owed Background check\. \$50\.00\. Due Feb 10, 2099\. It is not charged here\. Mark done Not owed/);
  await owner.tap('ud-paid', 'Paid another way');
  assert.match(owner.words(), /Say how it was paid\. Save Not now/);
  await owner.tap('ud-close-send', 'Save');
  assert.equal(owner.closes().length, 0, 'nothing is saved without a note');
  assert.match(owner.words(), /Say how it was paid\. Say how it was paid\. Save/);
  owner.fields['ud-note'] = 'Check 1042 at the desk';
  await owner.tap('ud-close-send', 'Save');
  assert.deepEqual(owner.closes(), [{ path: '/v1/upgrades/u1/dues/d1/close', body: { outcome: 'paid_elsewhere', note: 'Check 1042 at the desk' } }]);
  delete owner.fields['ud-note'];
  await owner.tap('ud-not-owed', 'Not owed');
  assert.match(owner.words(), /Say why it is not owed\. Save Not now/);
  owner.fields['ud-note'] = 'Owner waived it';
  await owner.tap('ud-close-send', 'Save');
  assert.deepEqual(owner.closes()[1], { path: '/v1/upgrades/u1/dues/d1/close', body: { outcome: 'not_owed', note: 'Owner waived it' } });
  owner.fields['ud-note'] = 'Done at the county office';
  await owner.tap('ud-done', 'Mark done');
  await owner.tap('ud-close-send', 'Save');
  assert.deepEqual(owner.closes()[2], { path: '/v1/upgrades/u1/dues/d3/close', body: { outcome: 'done', note: 'Done at the county office' } });
  // A refusal is shown as it comes.
  const held = await desk({ me: OWNER, post: path => (path.endsWith('/close') ? refuse(409, 'charge_unconfirmed', 'A charge for this payment has no answer yet. Look it up first.') : undefined) });
  held.fields['ud-note'] = 'Cash';
  await held.tap('ud-paid', 'Paid another way');
  await held.tap('ud-close-send', 'Save');
  assert.match(held.words(), /A charge for this payment has no answer yet\. Look it up first\./);
});

test('the promotion on a fee that is not paid yet can be changed, with a name, and the server sets the new fee', async () => {
  const flow = { upgrades: [upgrade([FEE], { fee: { listCents: 34900, discountCents: 0, dueCents: 34900, discountNote: '', canChangeDiscount: true } })] };
  // 34900 less 5000 is 29900.
  const page = await desk({ flow, post: path => (path.endsWith('/fee-discount') ? ok({ upgrade: upgrade([{ ...FEE, amountCents: 29900 }], { fee: { listCents: 34900, discountCents: 5000, dueCents: 29900, discountNote: 'Spring open house', canChangeDiscount: true } }) }) : undefined) });
  assert.match(page.words(), /Charge fee Change the promotion$/);
  await page.tap('ud-promo', 'Change the promotion');
  assert.match(page.words(), /Is there a promotion on the fee\? No \$50\.00 off \$75\.00 off \$100\.00 off Other amount Other amount Name the promotion Save Not now/);
  page.fields['ud-off'] = '5000';
  await page.tap('ud-promo-send', 'Save');
  assert.equal(page.sent.length, 0);
  assert.match(page.words(), /Name the promotion for the money off\./);
  page.fields['ud-off-note'] = 'Spring open house';
  await page.tap('ud-promo-send', 'Save');
  assert.deepEqual(page.sent, [{ path: '/v1/upgrades/u1/fee-discount', body: { discountCents: 5000, note: 'Spring open house' } }]);
  assert.match(page.text(), /Fee after the promotion is \$299\.00\./);

  const typed = await desk({ flow, post: path => (path.endsWith('/fee-discount') ? refuse(409, 'discount_too_big', 'You can take up to $100.00 off the fee. Only an owner can take off more.') : undefined) });
  await typed.tap('ud-promo', 'Change the promotion');
  Object.assign(typed.fields, { 'ud-off': 'other', 'ud-off-other': 'lots', 'ud-off-note': 'Friends' });
  await typed.tap('ud-promo-send', 'Save');
  assert.match(typed.words(), /Enter the money off like 50 or 62\.50\./);
  typed.fields['ud-off-other'] = '150';
  await typed.tap('ud-promo-send', 'Save');
  assert.deepEqual(typed.sent, [{ path: '/v1/upgrades/u1/fee-discount', body: { discountCents: 15000, note: 'Friends' } }]);
  assert.match(typed.words(), /You can take up to \$100\.00 off the fee\. Only an owner can take off more\./);
  assert.doesNotMatch((await desk()).card(), /Change the promotion/);
});

test('a manager can add a year in full for a student already in ADP, only when the server offers it', async () => {
  // Monthly: 12 payments of 25900 is 310800. Less 15 percent it is 264180. The family saves 46620.
  const year = { offered: true, payments: 12, eachCents: 25900, fullCents: 310800, lumpCents: 264180, savesCents: 46620, from: '2099-02-15', through: '2100-02-14', nextBillOn: '2100-02-15' };
  const page = await desk({ canSetPrice: true, flow: { upgrades: [] }, post: (path, body) => (path === '/v1/memberships/ms1/upgrade-year' ? ok(body.preview ? { preview: true, year } : { upgrade: upgrade([YEAR], { kind: 'year_only' }) }) : undefined) });
  assert.deepEqual(page.sent, [{ path: '/v1/memberships/ms1/upgrade-year', body: { preview: true } }]);
  assert.match(page.words(), /^Upgrade payments Pay a year in full$/);
  await page.tap('ud-year', 'Pay a year in full');
  assert.match(page.words(), /One year is 12 payments of \$259\.00\. That is \$3,108\.00\. Less 15 percent it is \$2,641\.80\. The family saves \$466\.20\. It covers the bills from Feb 15, 2099 through Feb 14, 2100\. The next bill after that is on Feb 15, 2100\. The card fee is added when it is charged\. A school lead or an owner presses Charge the year\. Add the year payment Not now/);
  assert.equal(page.sent.length, 1, 'looking adds nothing');
  page.setFlow({ upgrades: [upgrade([YEAR], { kind: 'year_only', state: 'active' })] });
  await page.tap('ud-year-send', 'Add the year payment');
  assert.deepEqual(page.sent[1], { path: '/v1/memberships/ms1/upgrade-year', body: { expectedLumpCents: 264180 } });
  assert.match(page.words(), /Year paid in full\. \$2,641\.80\. Due Feb 10, 2099\. This covers the bills from Feb 15, 2099 through Feb 14, 2100\. Charge the year$/);
  assert.doesNotMatch(page.card(), /data-act="ud-year"/, 'no second year while one is open');

  // The server does not offer it (the switch is off, or the student is not in ADP): nothing is drawn.
  const no = await desk({ canSetPrice: true, flow: { upgrades: [] } });
  assert.equal(no.card(), '');
  // Not a manager: the server is not even asked.
  const frontDesk = await desk({ canSetPrice: false, flow: { upgrades: [] } });
  assert.equal(frontDesk.sent.length, 0);
  // With the upgrade switch off nobody is asked, manager or not.
  const off = await desk({ canSetPrice: true, flow: null });
  assert.equal(off.sent.length, 0);
  // A refusal on the save is shown as it comes.
  const stopped = await desk({ canSetPrice: true, flow: { upgrades: [] }, post: (path, body) => (path.endsWith('/upgrade-year') ? (body.preview ? ok(year) : refuse(409, 'year_not_offered', 'This bill is split between two payers. Paid in full is not offered here. Ask an owner.')) : undefined) });
  await stopped.tap('ud-year', 'Pay a year in full');
  await stopped.tap('ud-year-send', 'Add the year payment');
  assert.match(stopped.words(), /This bill is split between two payers\. Paid in full is not offered here\. Ask an owner\./);
});

test('Payments to fix lists the upgrade payments to take and the step downs a manager has to finish', async () => {
  const dues = [
    { ...FEE, late: true, memberId: ANA, memberName: 'Ana Alder', locationId: 'waunakee', programName: 'Athlete Development Program' },
    { ...YEAR, state: 'charging', memberId: 'b2', memberName: 'Ben <b>Birch', locationId: 'verona', programName: 'Athlete Development Program' },
  ];
  const stepDowns = [
    { id: 'sd1', membershipId: 'ms1', memberId: ANA, memberName: 'Ana Alder', locationId: 'waunakee', planName: 'ADP', onDate: '2099-03-15', late: false, askedAt: '2099-02-20T15:00:00Z', nowCents: 25900, pays: 'a month' },
    { id: 'sd2', membershipId: 'ms9', memberId: 'c3', memberName: 'Cam Reed', locationId: 'waunakee', planName: 'Tiger Leaders', onDate: '2099-02-01', late: true, askedAt: '2099-01-20T15:00:00Z', nowCents: 21900, pays: 'a month' },
  ];
  const page = await desk({ hash: '#failed-payments', due: ok({ dues, stepDowns }), post: path => (path === '/v1/upgrades/step-downs/sd1/finish' ? ok({ saved: true }) : undefined) });
  assert.match(page.text(), /Upgrade payments to take Ana Alder Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. Late\. Athlete Development Program · Waunakee Open profile/);
  assert.match(page.text(), /Year paid in full\. \$2,641\.80\. Due Feb 10, 2099\. Look it up under Charges to check\. Then press Check again\. Athlete Development Program · Verona Open profile/);
  assert.match(page.html(), /Ben &lt;b&gt;Birch/);
  assert.match(page.html(), new RegExp(`data-act="open" data-id="${ANA}">Open profile<`));
  assert.match(page.text(), /Step downs to finish Ana Alder asked to step down to the standard membership\. It starts with the bill on Mar 15, 2099\. ADP · \$259\.00 a month · Waunakee Set the plan and price/);
  assert.match(page.text(), /Cam Reed asked to step down to the standard membership\. It starts with the bill on Feb 1, 2099\. That day has passed\. The family still pays the higher price\./);
  assert.equal(page.sent.length, 0);
  await page.tap('ud-down', 'Set the plan and price');
  assert.match(page.text(), /Standard plan Pick one Standard, \$199\.00 a month Price Save step down Not now/);
  await page.tap('ud-down-send', 'Save step down');
  assert.match(page.text(), /Pick the new membership\./);
  Object.assign(page.fields, { 'ud-down-plan': 'p4', 'ud-down-price': 'some' });
  await page.tap('ud-down-send', 'Save step down');
  assert.match(page.text(), /Enter the agreed price like 120 or 120\.50\./);
  assert.equal(page.sent.length, 0);
  // ADP 25900 a month from standard plus 6000: the manager types the standard price, 19900.
  page.fields['ud-down-price'] = '199';
  await page.tap('ud-down-send', 'Save step down');
  assert.deepEqual(page.sent, [{ path: '/v1/upgrades/step-downs/sd1/finish', body: { toPlanId: 'p4', amountCents: 19900 } }]);
  assert.match(page.text(), /Saved\. Ana Alder steps down on Mar 15, 2099\./);

  // A refusal is shown as it comes, and nothing is called saved.
  const refused = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns }), post: path => (path.endsWith('/finish') ? refuse(403, 'forbidden', 'A manager finishes a step down.') : undefined) });
  assert.doesNotMatch(refused.text(), /Upgrade payments to take/);
  await refused.tap('ud-down', 'Set the plan and price');
  Object.assign(refused.fields, { 'ud-down-plan': 'p4', 'ud-down-price': '199' });
  await refused.tap('ud-down-send', 'Save step down');
  assert.match(refused.text(), /A manager finishes a step down\./);
  assert.doesNotMatch(refused.text(), /Saved\./);
  // With the step down switch off the server sends none, and that part is not drawn.
  const none = await desk({ hash: '#failed-payments', due: ok({ dues, stepDowns: [] }) });
  assert.match(none.text(), /Upgrade payments to take/);
  assert.doesNotMatch(none.text(), /Step downs to finish/);
});

test('the file is on the page with the stamp, has no confirm or alert, and never builds a charge itself', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(index, /<script src="\.\/ui\/plan-change\.js\?v=20270201-r8"><\/script>\n<script src="\.\/ui\/upgrade-desk\.js\?v=20270201-r8"><\/script>/);
  const source = readFileSync(new URL('../ui/upgrade-desk.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(confirm|alert)\(/);
  assert.doesNotMatch(source, /category:|idempotencyKey|description:|locationId:/);
  // The only amount this file ever sends is a price a manager typed for a step down. A charge carries none.
  assert.deepEqual([...source.matchAll(/body: (\{[^}]*\})/g)].map(row => row[1]).filter(body => /amountCents/.test(body)), ['{ toPlanId: planId, amountCents: cents }']);
  assert.match(readFileSync(new URL('../ui/HOOKS.md', import.meta.url), 'utf8'), /## window\.CrmUpgradeDesk \(upgrade-desk\.js\), acts `ud-`/);
  assert.match(readFileSync(new URL('../ui/floor-desk.js', import.meta.url), 'utf8'), /root\.CrmPlanDesk\.dueHtml\(ctx\) \+ \(root\.CrmUpgradeDesk \? root\.CrmUpgradeDesk\.dueHtml\(ctx\) : ''\)/);
});

/* ── round 2 review ── */

test('a payment of an upgrade that ended has no charge button, and a year that waits names the day of the old price bill', async () => {
  const show = async (due: object, me: object = {}) => (await desk({ flow: { upgrades: [upgrade([due])] }, me }));
  const ended = await show({ ...FEE, canTake: false, why: 'ended' });
  assert.match(ended.words(), /Upgrade fee\. \$349\.00\. Due Feb 10, 2099\. This student is not in this program now\. This is not charged here\. An owner closes it\.$/);
  assert.doesNotMatch(ended.card(), /data-act="ud-take"/);
  await ended.click('ud-take', { 'data-up': 'u1', 'data-id': 'd1', 'data-member': ANA });
  assert.equal(ended.sent.length, 0, 'a tap that is not offered asks nothing');
  const early = await show({ ...YEAR, canTake: false, why: 'year_too_early', nextBillOn: '2099-02-15' });
  assert.match(early.words(), /A bill at the old price is due on Feb 15, 2099\. Take the year payment after that bill\.$/);
});

test('what the server wants read before the press is shown next to the total', async () => {
  const notes = ['A membership fee of $349.00 was paid at the register on Feb 8, 2099. If that was this upgrade fee, do not charge it again. Ask an owner to mark the fee as paid another way.',
    'Check that a school lead approved the application before you charge.'];
  const page = await desk({ take: body => ok(body.quote ? { ...CARD, notes } : { ...CARD, charged: true }) });
  await page.tap('ud-take', 'Charge fee');
  assert.match(page.words(), /Total \$359\.12 This charges Visa 1111\. A membership fee of \$349\.00 was paid at the register on Feb 8, 2099\. If that was this upgrade fee, do not charge it again\. Ask an owner to mark the fee as paid another way\. Check that a school lead approved the application before you charge\. Charge \$359\.12 Not now/);
  // The press is still the staff member's, and it sends what it always sent.
  await page.tap('ud-send', 'Charge $359.12');
  assert.deepEqual(page.takes()[1].body, { paymentMethodId: 'pm1', expectedTotalCents: 35912 });
  // A hostile note is text, never markup.
  const odd = await desk({ take: body => ok(body.quote ? { ...CARD, notes: ['<img src=x onerror=alert(1)>', 7] } : CARD) });
  await odd.tap('ud-take', 'Charge fee');
  assert.doesNotMatch(odd.card(), /<img/);
});

test('the front desk sees a step down to finish and who finishes it, with no button', async () => {
  const stepDowns = [{ id: 'sd1', membershipId: 'ms1', memberId: ANA, memberName: 'Ana Alder', locationId: 'waunakee', planName: 'ADP', onDate: '2099-03-15', late: false, askedAt: '2099-02-20T15:00:00Z', nowCents: 25900, pays: 'a month', canFinish: false }];
  const page = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns }) });
  assert.match(page.text(), /Ana Alder asked to step down to the standard membership\. It starts with the bill on Mar 15, 2099\. ADP · \$259\.00 a month · Waunakee A manager sets the plan and the price of a step down\./);
  assert.doesNotMatch(page.html(), /data-act="ud-down"/);
  await page.click('ud-down', { 'data-id': 'sd1' });
  assert.doesNotMatch(page.text(), /Save step down/);
  assert.equal(page.sent.length, 0);
  // A manager is offered it.
  const lead = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns: [{ ...stepDowns[0], canFinish: true }] }) });
  await lead.tap('ud-down', 'Set the plan and price');
  assert.match(lead.text(), /Save step down/);
});

test('a step down with an upgrade fee that is not paid: everybody is told an owner decides, and an owner saves it only with the tick', async () => {
  const fee = { dueId: 'due-1', upgradeId: 'up-1', kind: 'adp', programName: 'Athlete Development Program', cents: 34900, state: 'due', tick: 'Leave the fee open. It stays on the list of upgrade payments, and this change does not charge it.' };
  const notPaid = 'The $349.00 upgrade fee for Athlete Development Program is not paid.';
  const row = { id: 'sd1', membershipId: 'ms1', memberId: ANA, memberName: 'Ana Alder', locationId: 'waunakee', planName: 'ADP', onDate: '2099-03-15', late: false, askedAt: '2099-02-20T15:00:00Z', nowCents: 25900, pays: 'a month' };
  // The front desk and a manager: the server's sentence, the way to the profile, and no form.
  const forStaff = { ...row, canFinish: false, unpaidFee: { ...fee, message: `${notPaid} An owner decides what happens to the fee, and then sets the plan and the price.` } };
  const staff = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns: [forStaff] }) });
  assert.match(staff.text(), /ADP · \$259\.00 a month · Waunakee The \$349\.00 upgrade fee for Athlete Development Program is not paid\. An owner decides what happens to the fee, and then sets the plan and the price\. Open profile/);
  assert.doesNotMatch(staff.text(), /A manager sets the plan and the price of a step down\./);
  assert.doesNotMatch(staff.html(), /data-act="ud-down"/);
  await staff.click('ud-down', { 'data-id': 'sd1' });
  await staff.click('ud-down-send');
  assert.equal(staff.sent.length, 0);

  // An owner: the question, the form, and a box that is not ticked for them.
  const forOwner = { ...row, canFinish: true, unpaidFee: { ...fee, message: `${notPaid} Take it or close it under Upgrade payments first. Or tick the box to leave it open.` } };
  const replies: Reply[] = [refuse(409, 'fee_unpaid', `${notPaid} Take it or close it under Upgrade payments first. Or tick the box to leave it open. Nothing was changed.`), ok({ saved: true, onDate: '2099-03-15' })];
  const page = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns: [forOwner] }), post: path => (path.endsWith('/finish') ? replies.shift() : undefined) });
  assert.match(page.text(), /Take it or close it under Upgrade payments first\. Or tick the box to leave it open\. Set the plan and price Open profile/);
  await page.tap('ud-down', 'Set the plan and price');
  assert.match(page.html(), /<input type="checkbox"[^>]*data-act="ud-down-fee">/);
  assert.match(page.text(), /Leave the fee open\. It stays on the list of upgrade payments, and this change does not charge it\. Save step down Not now/);
  Object.assign(page.fields, { 'ud-down-plan': 'p4', 'ud-down-price': '199' });
  await page.tap('ud-down-send', 'Save step down');
  assert.match(page.text(), /Tick the box to leave the unpaid fee open\. Or take it or close it on the profile first\./);
  assert.equal(page.sent.length, 0, 'nothing is sent without the tick');
  await page.click('ud-down-fee', {}, true);
  assert.match(page.html(), /data-act="ud-down-fee" checked>/);
  // The server stops it (another fee by now): its sentence is shown, the box is cleared, and nothing is called saved.
  await page.tap('ud-down-send', 'Save step down');
  assert.deepEqual(page.sent, [{ path: '/v1/upgrades/step-downs/sd1/finish', body: { toPlanId: 'p4', amountCents: 19900, unpaidFee: { dueId: 'due-1', decision: 'stays_open' } } }]);
  assert.match(page.text(), /Nothing was changed\./);
  assert.doesNotMatch(page.text(), /Saved\./);
  assert.doesNotMatch(page.html(), /data-act="ud-down-fee" checked/);
  // Ticked again and saved.
  await page.click('ud-down-fee', {}, true);
  await page.tap('ud-down-send', 'Save step down');
  assert.equal(page.sent.length, 2);
  assert.match(page.text(), /Saved\. Ana Alder steps down on Mar 15, 2099\./);

  // A step down with no fee to ask about has no box and sends no answer.
  const plain = await desk({ hash: '#failed-payments', due: ok({ dues: [], stepDowns: [{ ...row, canFinish: true, unpaidFee: null }] }), post: path => (path.endsWith('/finish') ? ok({ saved: true }) : undefined) });
  await plain.tap('ud-down', 'Set the plan and price');
  assert.doesNotMatch(plain.html(), /ud-down-fee/);
  Object.assign(plain.fields, { 'ud-down-plan': 'p4', 'ud-down-price': '199' });
  await plain.tap('ud-down-send', 'Save step down');
  assert.deepEqual(plain.sent[0].body, { toPlanId: 'p4', amountCents: 19900 });
});
