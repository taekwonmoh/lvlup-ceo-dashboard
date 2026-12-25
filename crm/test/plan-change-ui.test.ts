/** Moving someone to another membership from their live profile, against a stubbed API. Invented people and prices. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANA, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ROW = { id: 'ms1', locationId: 'waunakee', status: 'active', planId: 'old', planName: 'Standard <b>', withNames: 'Ben Alder', changeOn: null, changeTo: '', canChange: true };
const LISTS = { plans: [
  { planId: 'p4', group: 'Standard', name: 'Standard', offered: true, amountCents: 20000, pays: 'every 4 weeks' }, { planId: 'p6', group: 'Standard', name: 'Standard', offered: true, amountCents: 110000, pays: 'every 6 months, paid up front' },
], canSeeOld: true };
const NEXT = { preview: true, same: false, planName: 'Standard - 6 months', amountCents: 110000, pays: 'every 6 months, paid up front', effectiveOn: '2026-12-24', waiting: false, nextBillOn: '2027-01-02', nowCents: 17900, gymdeskCollects: true };

async function profile(answer: (body: any) => Reply | 'lost', row: object = {}, canSetPrice = true) {
  const sent: any[] = [];
  const page = bootDesk('#members', (path, body, method = 'GET', query = new URLSearchParams()) => {
    if (path === '/v1/enroll/plans') return ok(query.get('old') ? { ...LISTS, oldPlans: [{ planId: 'x', group: 'Dusty', name: 'Dusty', offered: false, amountCents: 9000, pays: 'a month' }] } : LISTS);
    if (path === '/v1/memberships/ms1/transfer' && method === 'POST') {
      sent.push(body);
      const reply = answer(body);
      if (reply === 'lost') throw new TypeError('no answer');
      return reply;
    }
    const reply = full(path) as { status: number; body: any };
    return path === '/v1/desk/members/' + ANA ? ok({ ...reply.body, memberships: [{ ...ROW, ...row }], canSetPrice }) : reply;
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('open', { 'data-id': ANA });
  return { ...page, sent, click, set: (key: string, value: string) => page.type('pc-field', { 'data-key': key }, value), text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

test('staff see the new price before the change, and it is called changed only after the server saved it', async () => {
  const page = await profile(body => ok(body.preview ? NEXT : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02', charged: false }));
  assert.match(page.html(), /Standard &lt;b&gt;/);
  await page.click('pc-open', { 'data-id': 'ms1' });
  assert.match(page.html(), /<optgroup label="Standard"/);
  assert.doesNotMatch(page.html(), /Dusty/);
  await page.click('pc-lists', { 'data-old': '1' });
  assert.match(page.html(), /<optgroup label="Old prices"/);
  await page.click('pc-next');
  assert.match(page.text(), /Pick the new membership\./);
  assert.equal(page.sent.length, 0);
  page.set('planId', 'p6');
  await page.click('pc-next');
  assert.equal(page.sent[0].preview, true);
  assert.match(page.text(), /They pay \$179\.00 now\. The new price is \$1,100\.00 every 6 months \. The change happens now\. Their next payment is still Jan 2, 2027\./);
  assert.match(page.text(), /This also changes it for Ben Alder\./);
  assert.match(page.text(), /GymDesk still collects the next payment/);
  assert.doesNotMatch(page.text(), /Membership changed/);
  await page.click('pc-save');
  assert.deepEqual([page.sent[1].toPlanId, page.sent[1].expectedCents, page.sent[1].preview], ['p6', 110000, undefined]);
  assert.match(page.text(), /Membership changed\. The next payment is \$1,100\.00 on Jan 2, 2027\./);
  assert.equal(page.count('/v1/desk/members/' + ANA), 2, 'the profile is read again');
});

test('a price already set to start later is said to be canceled before the change is made', async () => {
  const page = await profile(() => ok({ ...NEXT, cancelsLater: { on: '2027-02-01', cents: 23900 } }));
  await page.click('pc-open', { 'data-id': 'ms1' });
  page.set('planId', 'p6');
  await page.click('pc-next');
  assert.match(page.text(), /The change to \$239\.00 on Feb 1, 2027 is canceled\./);
});

test('a refusal and a lost answer are said as they are', async () => {
  const replies: (Reply | 'lost')[] = [{ status: 409, body: { error: { code: 'price_required', message: 'Enter the agreed price.' } } }, ok(NEXT), 'lost'];
  const page = await profile(() => replies.shift()!);
  await page.click('pc-open', { 'data-id': 'ms1' });
  page.set('planId', 'p6');
  await page.click('pc-next');
  assert.match(page.text(), /Enter the agreed price\./);
  page.set('price', '1,050.50');
  await page.click('pc-next');
  assert.equal(page.sent[1].amountCents, 105050);
  await page.click('pc-save');
  assert.match(page.text(), /No answer came back, so this may have been saved\./);
  assert.doesNotMatch(page.text(), /Membership changed/);
});

test('without the right there is no button, and without the price right there is no price box', async () => {
  const reader = await profile(() => ok({}), { canChange: false });
  assert.doesNotMatch(reader.html(), /data-act="pc-open"/);
  const desk = await profile(() => ok({}), {}, false);
  await desk.click('pc-open', { 'data-id': 'ms1' });
  assert.match(desk.html(), /id="pc-planId"/);
  assert.doesNotMatch(desk.html(), /id="pc-price"/);
});
