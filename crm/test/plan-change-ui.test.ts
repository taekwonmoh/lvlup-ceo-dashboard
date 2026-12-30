/** Moving someone to another membership from their live profile, against a stubbed API. Invented people and prices. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANA, full, ok, TODAY } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ROW = { id: 'ms1', locationId: 'waunakee', status: 'active', planId: 'old', planName: 'Standard <b>', withNames: 'Ben Alder', changeOn: null, changeTo: '', canChange: true };
const LISTS = { plans: [
  { planId: 'p4', group: 'Standard', name: 'Standard', offered: true, amountCents: 20000, pays: 'every 4 weeks' }, { planId: 'p6', group: 'Standard', name: 'Standard', offered: true, amountCents: 110000, pays: 'every 6 months, paid up front' },
], canSeeOld: true };
const NEXT = { preview: true, same: false, planName: 'Standard - 6 months', amountCents: 110000, pays: 'every 6 months, paid up front', effectiveOn: '2026-12-24', waiting: false, nextBillOn: '2027-01-02', nowCents: 17900, gymdeskCollects: true };

/** What the server adds for a student with an add-on, a brother on the same bill, and a change already waiting. */
const WAITS = { transferId: 't9', toPlanId: 'p6', planName: 'ADP', toLocationId: 'waunakee', effectiveOn: '2027-03-01', amountCents: 25900, pays: 'every 4 weeks', savedBy: 'lee@example.test', savedAt: '2026-12-20T15:00:00Z', alsoEnd: [] };
const ADD_ON = { membershipId: 'ms2', planName: 'ADP Add-On', locationId: 'waunakee', status: 'active', addOn: true, canEnd: true, amountCents: 6000, pays: 'every 4 weeks', nextBillOn: '2027-01-05', studentNames: 'Ana Alder', endsOn: null };
const TEAM = { membershipId: 'ms3', planName: 'Demo Team', locationId: 'verona', status: 'hold', addOn: false, canEnd: false, amountCents: null, pays: null, nextBillOn: null, studentNames: ['Ana Alder', 'Ben Alder'], endsOn: null };
const FULL = { ...NEXT, gymdeskCollects: false, nowPays: 'every 2 weeks', fromPlanName: 'Standard', agreedPrice: false, movesSchool: false, fromLocationId: 'waunakee', toLocationId: 'waunakee',
  shared: false, students: [{ memberId: 'a1', name: 'Ana Alder' }], waitingChange: null, otherMemberships: [], alsoEnd: [], endsOn: null };

async function profile(answer: (body: any) => Reply | 'lost', row: object = {}, canSetPrice = true, cancel: () => Reply | 'lost' = () => ok({ cancelled: true, planName: 'ADP' })) {
  const sent: any[] = [];
  const cancels: any[] = [];
  const page = bootDesk('#members', (path, body, method = 'GET', query = new URLSearchParams()) => {
    if (path === '/v1/enroll/plans') return ok(query.get('old') ? { ...LISTS, oldPlans: [{ planId: 'x', group: 'Dusty', name: 'Dusty', offered: false, amountCents: 9000, pays: 'a month' }] } : LISTS);
    if (path === '/v1/memberships/ms1/transfer' && method === 'POST') {
      sent.push(body);
      const reply = answer(body);
      if (reply === 'lost') throw new TypeError('no answer');
      return reply;
    }
    if (/^\/v1\/memberships\/ms1\/transfer\/[^/]+\/cancel$/.test(path) && method === 'POST') {
      cancels.push({ path, body });
      const reply = cancel();
      if (reply === 'lost') throw new TypeError('no answer');
      return reply;
    }
    const reply = full(path) as { status: number; body: any };
    return path === '/v1/desk/members/' + ANA ? ok({ ...reply.body, memberships: [{ ...ROW, ...row }], canSetPrice }) : reply;
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  await click('open', { 'data-id': ANA });
  return {
    ...page, sent, cancels, click, set: (key: string, value: string) => page.type('pc-field', { 'data-key': key }, value),
    tick: (key: string, on = true, id = '') => page.type('pc-field', { 'data-key': key, ...(id ? { 'data-id': id } : {}) }, on),
    text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '),
  };
}
/** Opens the form, picks the six month plan, and asks for the price. */
async function toConfirm(page: Awaited<ReturnType<typeof profile>>, on = '') {
  await page.click('pc-open', { 'data-id': 'ms1' });
  page.set('planId', 'p6');
  if (on) page.set('on', on);
  await page.click('pc-next');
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
  assert.match(page.text(), /They pay \$179\.00 now\. The new price is \$1,100\.00 every 6 months \. The membership and the price both change today\. Their next payment is still Jan 2, 2027\./);
  assert.match(page.text(), /This also changes it for Ben Alder\./, 'an older server names nobody, so the profile does');
  // Staff no longer do anything in GymDesk, so the line sends them to an owner and never names it.
  assert.match(page.text(), /The CRM does not collect the next payment yet\. Ask an owner to check this bill before the change\./);
  assert.doesNotMatch(page.text(), /Change it in GymDesk|GymDesk still collects the next payment/);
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

test('both amounts are shown with how often they are paid, and a new rhythm is said in its own line', async () => {
  const page = await profile(body => ok(body.preview ? { ...FULL, nowCents: 9500, amountCents: 25900, pays: 'every 4 weeks', planName: 'ADP', agreedPrice: true } : { transfer: {}, amountCents: 25900, billingFollowThrough: true, nextBillOn: '2027-01-02' }));
  await toConfirm(page);
  assert.match(page.text(), /They pay \$95\.00 every 2 weeks now\. The new price is \$259\.00 every 4 weeks \. This is the agreed price that was typed in\./);
  assert.match(page.text(), /The bill changes from every 2 weeks to every 4 weeks\./);
  assert.doesNotMatch(page.html(), /<select[^>]*data-key="(pays|rhythm|cadence)"/, 'nobody picks a rhythm here');
  const same = await profile(() => ok({ ...FULL, nowPays: 'every 6 months' }));
  await toConfirm(same);
  assert.match(same.text(), /They pay \$179\.00 every 6 months now\. The new price is \$1,100\.00 every 6 months \./);
  assert.doesNotMatch(same.text(), /The bill changes from/);
});

test('the membership and the price are said to change on the same day, and a move to another school is named', async () => {
  const later = await profile(() => ok({ ...FULL, waiting: true, effectiveOn: '2027-03-01', movesSchool: true, toLocationId: 'verona' }));
  await later.click('pc-open', { 'data-id': 'ms1' });
  assert.match(later.text(), /Starts on The membership and the price both change on this day\./);
  later.set('planId', 'p6');
  later.set('on', '2027-03-01');
  await later.click('pc-next');
  assert.equal(later.sent[0].effectiveOn, '2027-03-01');
  assert.match(later.text(), /The membership and the price both change on Mar 1, 2027\. Until then they stay on Standard and are billed as they are now\. Their next payment is still Jan 2, 2027\. Nothing is charged by this change\./);
  assert.match(later.text(), /This moves the student and the bill from Waunakee to Verona\./);
  assert.doesNotMatch(later.text(), /By Mar 1, 2027 they pay/);
  // A 2027 price that starts before the change is the price the family is on by that day.
  const raised = await profile(() => ok({ ...FULL, waiting: true, effectiveOn: '2027-03-01', paysOnChangeDayCents: 18900 }));
  await toConfirm(raised, '2027-03-01');
  assert.match(raised.text(), /They pay \$179\.00 every 2 weeks now\. By Mar 1, 2027 they pay \$189\.00 every 2 weeks\. The new price is/);
  const now = await profile(() => ok(FULL));
  await toConfirm(now);
  assert.match(now.text(), /The membership and the price both change today\./);
  assert.doesNotMatch(now.text(), /This moves the student/);
});

test('the other memberships and their bills are listed, and an add-on ends only when its box is ticked', async () => {
  const saved = { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02', waiting: true, effectiveOn: '2027-03-01' };
  const page = await profile(body => ok(body.preview ? { ...FULL, waiting: true, effectiveOn: '2027-03-01', otherMemberships: [ADD_ON, TEAM] } : { ...saved, willEnd: [{ membershipId: 'ms2', planName: 'ADP Add-On', endsOn: '2027-03-01' }] }));
  await toConfirm(page, '2027-03-01');
  assert.match(page.text(), /They have other memberships too\. This change does not touch them\. Their bills keep running unless you tick a box to end one\./);
  assert.match(page.text(), /ADP Add-On \$60\.00 every 4 weeks · next payment Jan 5, 2027 · Waunakee · for Ana Alder/);
  assert.match(page.text(), /Demo Team Verona · On hold · for Ana Alder and Ben Alder/);
  assert.match(page.html(), /<input type="checkbox"[^>]*data-key="end" data-id="ms2"> <span>Also end ADP Add-On on Mar 1, 2027\. Its bill stops\.<\/span>/);
  assert.doesNotMatch(page.html(), /data-key="end" data-id="ms3"/, 'a membership the server will not end has no box');
  assert.doesNotMatch(page.html(), /data-key="end"[^>]* checked/, 'nothing is ticked for them');
  page.tick('end', true, 'ms2');
  await page.click('pc-save');
  assert.deepEqual(page.sent[1].alsoEnd, ['ms2']);
  assert.match(page.text(), /Saved\. The membership and the price change on Mar 1, 2027\. ADP Add-On ends on Mar 1, 2027\. Nothing was charged\./);

  const left = await profile(body => ok(body.preview ? { ...FULL, otherMemberships: [ADD_ON] } : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02', ended: [] }));
  await toConfirm(left);
  assert.match(left.text(), /They have another membership too\. This change does not touch it\. Its bill keeps running unless you tick the box to end it\./);
  assert.match(left.text(), /Also end ADP Add-On today\. Its bill stops\./);
  left.tick('end', true, 'ms2');
  left.tick('end', false, 'ms2');
  await left.click('pc-save');
  assert.equal('alsoEnd' in left.sent[1], false, 'an add-on nobody ticked is left alone');
  assert.doesNotMatch(left.text(), /ends on/);

  const fixed = await profile(() => ok({ ...FULL, otherMemberships: [TEAM, { ...ADD_ON, endsOn: '2027-02-01' }] }));
  await toConfirm(fixed);
  assert.match(fixed.text(), /This change does not touch them\. Their bills keep running\./);
  assert.match(fixed.text(), /last day Feb 1, 2027/);
  assert.doesNotMatch(fixed.html(), /data-key="end"/);
});

test('a membership shared by two students changes only after a yes that names them', async () => {
  const students = [{ memberId: 'a1', name: 'Ana Alder' }, { memberId: 'b2', name: 'Ben Alder' }];
  const page = await profile(body => ok(body.preview ? { ...FULL, shared: true, students } : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02' }));
  await toConfirm(page);
  assert.match(page.text(), /Ana Alder and Ben Alder share this membership and its one bill\. This change is for all of them\./);
  assert.match(page.text(), /Yes, change it for Ana Alder and Ben Alder\./);
  assert.doesNotMatch(page.text(), /This also changes it for/);
  await page.click('pc-save');
  assert.equal(page.sent.length, 1, 'nothing is sent without the tick');
  assert.match(page.text(), /Tick the box to change it for every student named\. Or go back\./);
  page.tick('shared');
  await page.click('pc-save');
  assert.deepEqual(page.sent[1].confirmStudents, ['a1', 'b2']);
  assert.match(page.text(), /Membership changed\./);
});

test('a change that already waits is shown with its price, and it is replaced only after a tick', async () => {
  const page = await profile(body => ok(body.preview ? { ...FULL, waitingChange: { ...WAITS, alsoEnd: [{ membershipId: 'ms2', planName: 'ADP Add-On' }] } } : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02', replaced: WAITS }));
  await toConfirm(page);
  assert.match(page.text(), /A change to ADP at \$259\.00 every 4 weeks is already saved for Mar 1, 2027, by lee@example\.test\. It also ends ADP Add-On\. This new change takes its place\./);
  await page.click('pc-save');
  assert.equal(page.sent.length, 1);
  assert.match(page.text(), /Tick the box to replace the change that is already saved\. Or go back\./);
  page.tick('replace');
  await page.click('pc-save');
  assert.equal(page.sent[1].replaceWaiting, 't9');
  assert.equal('confirmStudents' in page.sent[1], false);

  // Going back for another day asks again: a tick never carries over to a new answer.
  const again = await profile(() => ok({ ...FULL, waitingChange: WAITS }));
  await toConfirm(again);
  again.tick('replace');
  await again.click('pc-back');
  await again.click('pc-next');
  assert.doesNotMatch(again.html(), /data-key="replace"[^>]* checked/);

  const same = await profile(() => ok({ ...FULL, same: true, waitingChange: WAITS }));
  await toConfirm(same);
  assert.match(same.text(), /They already have this membership\. Pick another one\. To stop the change saved for Mar 1, 2027, close this and use Cancel this change\./);
});

test('the profile shows the price of a waiting change, and Cancel asks once in the page before it is sent', async () => {
  const waiting = { changeOn: '2027-03-01', changeTo: 'ADP', changeId: 't9', changeCents: 25900, changePays: 'every 4 weeks', changeBy: 'lee@example.test' };
  const page = await profile(() => ok({}), waiting);
  assert.match(page.text(), /Changes to ADP on Mar 1, 2027\. The price will be \$259\.00 every 4 weeks\. Saved by lee@example\.test\./);
  assert.match(page.html(), /data-act="pc-drop" data-id="ms1">Cancel this change</);
  await page.click('pc-drop', { 'data-id': 'ms1' });
  assert.equal(page.cancels.length, 0, 'the first tap only asks');
  assert.match(page.text(), /Cancel the change to ADP on Mar 1, 2027\? The membership and the price stay as they are now\. Nothing is charged\./);
  await page.click('pc-drop-no');
  assert.doesNotMatch(page.text(), /Cancel the change to ADP/);
  assert.equal(page.cancels.length, 0);
  await page.click('pc-drop', { 'data-id': 'ms1' });
  await page.click('pc-drop-yes');
  assert.deepEqual(page.cancels.map(row => row.path), ['/v1/memberships/ms1/transfer/t9/cancel']);
  assert.match(page.text(), /The change to ADP was canceled\. Nothing was charged\./);
  assert.equal(page.count('/v1/desk/members/' + ANA), 2, 'the profile is read again');
  for (const file of ['plan-change.js', 'staff.js']) assert.doesNotMatch(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8').split('\n').filter(line => /pc-drop|cancelWaiting/.test(line)).join('\n'), /\b(confirm|alert)\(/);

  const ends = await profile(() => ok({}), { ...waiting, changeEnds: 'ADP Add-On' });
  assert.match(ends.text(), /The price will be \$259\.00 every 4 weeks\. ADP Add-On ends that day\. Saved by lee@example\.test\./);
  await ends.click('pc-drop', { 'data-id': 'ms1' });
  assert.match(ends.text(), /The membership and the price stay as they are now\. ADP Add-On does not end\. Nothing is charged\./);

  const reader = await profile(() => ok({}), { ...waiting, canChange: false, changeCents: undefined });
  assert.match(reader.text(), /Changes to ADP on Mar 1, 2027\. Saved by lee@example\.test\./);
  assert.doesNotMatch(reader.html(), /pc-drop|pc-open/);
  const old = await profile(() => ok({}), { changeOn: '2027-03-01', changeTo: 'ADP' });
  assert.doesNotMatch(old.html(), /pc-drop/, 'without the id of the change there is nothing to cancel');
});

test('a cancel that fails says what happened and never says canceled', async () => {
  const waiting = { changeOn: '2027-03-01', changeTo: 'ADP', changeId: 't9', changeCents: 25900, changePays: 'every 4 weeks', changeBy: '' };
  const gone = await profile(() => ok({}), waiting, true, () => ({ status: 404, body: { error: { code: 'not_found', message: 'That change already happened. Nothing was changed.' } } }));
  await gone.click('pc-drop', { 'data-id': 'ms1' });
  await gone.click('pc-drop-yes');
  assert.match(gone.text(), /That change already happened\. Nothing was changed\./);
  assert.doesNotMatch(gone.text(), /was canceled/);
  const lost = await profile(() => ok({}), waiting, true, () => 'lost');
  await lost.click('pc-drop', { 'data-id': 'ms1' });
  await lost.click('pc-drop-yes');
  assert.match(lost.text(), /No answer came back, so the change may have been canceled\. Check the membership on this profile before you try again\./);
  const off = await profile(() => ok({}), waiting, true, () => ({ status: 503, body: {} }));
  await off.click('pc-drop', { 'data-id': 'ms1' });
  await off.click('pc-drop-yes');
  assert.match(off.text(), /Changing a membership is turned off\. Nothing was changed\./);
});

test('a manager is asked for the agreed price, and the front desk is told to ask a manager', async () => {
  const stop = (askManager: boolean, message: string): Reply => ({ status: 409, body: { error: { code: 'price_required', message }, currentAmountCents: 17900, planAmountCents: 25900, askManager, charged: false } });
  const manager = await profile(body => (body.amountCents ? ok({ ...FULL, amountCents: body.amountCents, agreedPrice: true }) : stop(false, 'Enter the agreed price. They pay $179.00 now and the new membership is $259.00.')));
  await manager.click('pc-open', { 'data-id': 'ms1' });
  assert.match(manager.text(), /Agreed price, in dollars \(optional\)/);
  manager.set('planId', 'p6');
  await manager.click('pc-next');
  assert.match(manager.text(), /Enter the agreed price\. They pay \$179\.00 now and the new membership is \$259\.00\./);
  assert.match(manager.html(), /<label>Agreed price, in dollars<input id="pc-price"/, 'the box is no longer optional');
  manager.set('price', 'lots');
  await manager.click('pc-next');
  assert.match(manager.text(), /Enter the agreed price like 120 or 120\.50\./);
  manager.set('price', '229');
  await manager.click('pc-next');
  assert.equal(manager.sent[1].amountCents, 22900);
  assert.match(manager.text(), /The new price is \$229\.00 every 6 months \. This is the agreed price that was typed in\./);

  const desk = await profile(() => stop(true, 'Ask a manager to set the agreed price. They pay $179.00 now and the new membership is $259.00.'), {}, false);
  await toConfirm(desk);
  assert.match(desk.text(), /Ask a manager to set the agreed price\. They pay \$179\.00 now and the new membership is \$259\.00\./);
  assert.doesNotMatch(desk.html(), /id="pc-price"/);
  assert.doesNotMatch(desk.html(), /data-act="pc-save"/);
});

test('a bill split between two parents is warned about before the change is saved', async () => {
  const split = await profile(() => ok(FULL), { split: true });
  await toConfirm(split);
  assert.match(split.text(), /This bill is split between two parents\. A share that is more than a parent agreed to is not charged\. If the price goes up or the rhythm changes, both parents must agree before that bill\./);
  const whole = await profile(() => ok(FULL), { split: false });
  await toConfirm(whole);
  assert.doesNotMatch(whole.text(), /split between two parents/);
});

test('a day that has passed or does not exist is stopped before anything is sent', async () => {
  const page = await profile(() => ok(FULL));
  await page.click('pc-open', { 'data-id': 'ms1' });
  page.set('planId', 'p6');
  assert.match(page.html(), new RegExp(`id="pc-on"[^>]*value="${TODAY}" type="date" min="${TODAY}"`));
  for (const [typed, words] of [['', /Pick the day it starts\./], ['2020-03-01', /That day has passed\. Pick today or a later day\./], ['2099-02-31', /That day does not exist\. Pick the day it starts\./],
    ['2099-13-01', /That day does not exist/], ['03/01/2099', /That day does not exist/], ['20990-03-01', /That day does not exist/]] as const) {
    page.set('on', typed);
    await page.click('pc-next');
    assert.match(page.text(), words, typed);
  }
  assert.equal(page.sent.length, 0);
  page.set('on', TODAY);
  await page.click('pc-next');
  assert.equal(page.sent[0].effectiveOn, TODAY);
  assert.match(page.html(), /data-act="pc-save"/);
});

test('an upgrade fee that is not paid: staff are shown the stop as it comes, and an owner changes it only after the tick', async () => {
  const notPaid = 'The $349.00 upgrade fee for Athlete Development Program is not paid.';
  // Anybody but an owner: the server stops the first look. Its sentence is shown, and there is nothing to save.
  const stopped = await profile(() => ({ status: 409, body: { error: { code: 'fee_unpaid', message: `${notPaid} An owner decides what happens to the fee before this student leaves the program. Nothing was changed.` }, askOwner: true, charged: false } }));
  await toConfirm(stopped);
  assert.match(stopped.text(), /The \$349\.00 upgrade fee for Athlete Development Program is not paid\. An owner decides what happens to the fee before this student leaves the program\. Nothing was changed\./);
  assert.doesNotMatch(stopped.html(), /data-act="pc-save"/);
  assert.doesNotMatch(stopped.html(), /data-key="fee"/);
  assert.equal(stopped.sent.length, 1);

  // An owner: the question and its box come with the first look.
  const unpaidFee = { dueId: 'due-1', upgradeId: 'up-1', kind: 'adp', programName: 'Athlete Development Program', cents: 34900, state: 'due',
    message: `${notPaid} Take it or close it under Upgrade payments first. Or tick the box to leave it open.`, tick: 'Leave the fee open. It stays on the list of upgrade payments, and this change does not charge it.' };
  const page = await profile(body => ok(body.preview ? { ...FULL, unpaidFee } : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02' }));
  await toConfirm(page);
  assert.match(page.text(), /Take it or close it under Upgrade payments first\. Or tick the box to leave it open\. Leave the fee open\. It stays on the list of upgrade payments, and this change does not charge it\./);
  assert.match(page.html(), /<input type="checkbox"[^>]*data-act="pc-field" data-key="fee">/);
  await page.click('pc-save');
  assert.equal(page.sent.length, 1, 'nothing is sent without the tick');
  assert.match(page.text(), /Tick the box to leave the unpaid fee open\. Or go back, and take it or close it first\./);
  page.tick('fee');
  await page.click('pc-save');
  assert.deepEqual(page.sent[1].unpaidFee, { dueId: 'due-1', decision: 'stays_open' });
  assert.match(page.text(), /Membership changed\./);
  // Unticked again before the save: no answer is sent.
  const undone = await profile(body => ok(body.preview ? { ...FULL, unpaidFee } : { transfer: {}, amountCents: 110000 }));
  await toConfirm(undone);
  undone.tick('fee');
  undone.tick('fee', false);
  await undone.click('pc-save');
  assert.equal(undone.sent.length, 1);

  // A change with no fee to ask about has no box and sends no answer.
  const plain = await profile(body => ok(body.preview ? FULL : { transfer: {}, amountCents: 110000, billingFollowThrough: true, nextBillOn: '2027-01-02' }));
  await toConfirm(plain);
  assert.doesNotMatch(plain.html(), /data-key="fee"/);
  await plain.click('pc-save');
  assert.equal('unpaidFee' in plain.sent[1], false);
});

test('the Legacy price is the owner\'s alone: nobody else gets a price box for a Legacy student or a Legacy plan, and the list asked for is the one for a change', async () => {
  const asked: string[] = [];
  const boot = async (row: object, more: object) => {
    const page = bootDesk('#members', (path, _body, _method = 'GET', query = new URLSearchParams()) => {
      if (path === '/v1/enroll/plans') {
        asked.push(String(query.get('for')));
        return ok({ plans: [...LISTS.plans, { planId: 'lg', group: 'Legacy', name: 'Legacy', offered: true, amountCents: 29900, pays: 'every 4 weeks', upgradeOnly: true, legacy: true }], canSeeOld: false });
      }
      const reply = full(path) as { status: number; body: any };
      return path === '/v1/desk/members/' + ANA ? ok({ ...reply.body, memberships: [{ ...ROW, ...row }], canSetPrice: true, ...more }) : reply;
    }, 1280);
    await page.settle();
    page.click('open', { 'data-id': ANA });
    await page.settle();
    page.click('pc-open', { 'data-id': 'ms1' });
    await page.settle();
    return page;
  };
  // A manager on a Standard student: the box is there until Legacy is picked, and what was typed goes with it.
  const manager = await boot({}, { canSetLegacyPrice: false });
  assert.deepEqual(asked, ['change']);
  assert.match(manager.html(), /id="pc-price"/);
  manager.type('pc-field', { 'data-key': 'price' }, '250');
  manager.type('pc-field', { 'data-key': 'planId' }, 'lg');
  await manager.settle();
  assert.doesNotMatch(manager.html(), /id="pc-price"/);
  manager.type('pc-field', { 'data-key': 'planId' }, 'p4');
  await manager.settle();
  assert.match(manager.html(), /id="pc-price"[^>]*value=""/);
  // A manager on a student who is Legacy already: no box, whatever is picked.
  const onLegacy = await boot({ planName: 'Legacy', legacy: true }, { canSetLegacyPrice: false });
  assert.doesNotMatch(onLegacy.html(), /id="pc-price"/);
  // An owner types it.
  const owner = await boot({ planName: 'Legacy', legacy: true }, { canSetLegacyPrice: true });
  owner.type('pc-field', { 'data-key': 'planId' }, 'lg');
  await owner.settle();
  assert.match(owner.html(), /id="pc-price"/);
});
