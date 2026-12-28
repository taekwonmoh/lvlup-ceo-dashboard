/** The window that asks about the money when staff press Cancel on an event roster: one press is one refund, and it never says refunded when it is not. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply } from './live-desk-harness.ts';

const RID = '00000000-0000-4000-8000-0000000000f1';
const RID2 = '00000000-0000-4000-8000-0000000000f2';
const REF = '00000000-0000-4000-8000-0000000000e1';
const CANCEL = `/v1/events/${EVENT}/registrations/${RID}/cancel`;
const REFUND = `/v1/billing/payments/${REF}/refund`;
const LIST = ok({ charges: false, payOnlineSchools: ['waunakee'], events: [{
  id: EVENT, title: 'Winter Camp', name: 'Winter Camp', type: 'summer_camp', eventType: 'summer_camp', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee',
  capacity: 9, registered: 2, memberPriceCents: 5000, nonMemberPriceCents: 6500, tiers: [],
}] });
const VISA = {
  paymentRef: REF, methodLabel: 'Visa ending 1111', byHand: false, paidOn: '2026-12-20', amountCents: 5150, refundedCents: 0, returnedCents: 0, disputedCents: 0, leftCents: 5150, paymentCents: 5150, people: 1,
};
const LOOK = (more: Record<string, unknown> = {}, payment: Record<string, unknown> | null = {}) => ({
  registrationId: RID, eventId: EVENT, eventName: 'Winter Camp', name: 'Ana Alder', status: 'registered', enabled: true, ask: true,
  payment: payment && { ...VISA, ...payment }, refund: { amountCents: 5150 }, why: '', tells: false, ...more,
});
const REFUNDED = ok({ refunded: true, duplicate: false, type: 'refund', amountCents: 5150, methodLabel: 'Visa ending 1111', invoiceNumber: 'RF1' }, 201);
const no = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message } } });
const GONE = no(404, 'not_on_roster', 'They are not on this roster any more.');
const DOWN: Reply = { status: 0, body: null };

/** Each list is used up one answer at a time, and its last answer is kept. */
async function desk(answers: { look?: Reply[]; refund?: Reply[]; off?: Reply[]; two?: boolean; more?: (path: string, method: string) => Reply | null }) {
  let gone = false;
  const next = (list: Reply[]) => { const reply = list.length > 1 ? list.shift()! : list[0]; if (reply === DOWN) throw new TypeError('offline'); return reply; };
  const looks = answers.look ?? [ok(LOOK())];
  const page = await openDesk('#events', (path, _body, method) => {
    if (path === CANCEL && method === 'GET') return next(looks);
    if (path === CANCEL) { const reply = next(answers.off ?? [ok({ enabled: true, persisted: true, paid: true, refunded: true })]); gone = gone || reply.status === 200; return reply; }
    const more = answers.more?.(path, method ?? 'GET');
    if (more) return more;
    if (path === REFUND) return next(answers.refund ?? [REFUNDED]);
    if (path === '/v1/desk/events') return LIST;
    if (path === `/v1/events/${EVENT}/roster`) {
      return ok({ eventId: EVENT, title: 'Winter Camp', capacity: 9, registered: 2, checking: [], attendees: gone ? [] : [{ id: RID, memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', registeredAt: null, payment: null },
        ...(answers.two ? [{ id: RID2, memberId: null, name: 'Kim Sample', kind: 'guest', status: 'registered', registeredAt: null, payment: null }] : [])] });
    }
    return full(path);
  });
  await page.click('event-jump', { 'data-id': EVENT });
  const order = () => page.sent.filter(row => row.path === CANCEL || row.path === REFUND).map(row => (row.path === REFUND ? 'refund' : 'off'));
  const box = () => { const html = page.html(); const at = html.indexOf('ec-sheet'); return at < 0 ? '' : html.slice(at).replace(/<input[^>]*value="([^"]*)"[^>]*>/g, ' [$1] ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '); };
  return { ...page, order, box, cancel: () => page.tap('roster-cancel', 'Cancel') };
}

test('the window shows who, what was paid and how, and sends one refund before it takes them off', async () => {
  const page = await desk({});
  await page.cancel();
  assert.deepEqual(page.order(), [], 'opening it changes nothing');
  assert.match(page.box(), /Take Ana Alder off\? Winter Camp Ana Alder paid \$51\.50 with Visa ending 1111 on Dec 20\./);
  assert.match(page.box(), /Reason for the refund \[Not coming to Winter Camp\]/);
  assert.match(page.box(), /The refund goes back to Visa ending 1111 and can take a few days/);
  assert.match(page.box(), /Take off and refund \$51\.50 Take off, keep the payment Keep on the roster/);
  page.fields['ec-reason'] = 'Broken arm';
  await page.tap('ec-refund', 'Take off and refund $51.50');
  assert.deepEqual(page.order(), ['refund', 'off']);
  const { idempotencyKey, ...sent } = page.posts(REFUND)[0].body;
  assert.deepEqual(sent, { amountCents: 5150, reason: 'Broken arm', confirm: true, registrationId: RID, eventId: EVENT });
  assert.ok(idempotencyKey.length >= 16);
  assert.match(page.box(), /Taken off .*Ana Alder is off the roster\..*\$51\.50/);
  await page.tap('ec-close', 'Close');
  assert.equal(page.box(), '');
  assert.doesNotMatch(page.text(), /Ana Alder/);
});

test('a tournament fee that is not refundable: the window says so, and the refund is the rest', async () => {
  // $60 was paid at an ATA Regional. The $5 ATA sign-up fee stays, so $55 goes back.
  const look = LOOK({ refund: { amountCents: 5500 }, feeStays: 'The $5 ATA sign-up fee is not refundable.' }, { amountCents: 6000, leftCents: 6000, paymentCents: 6000 });
  const page = await desk({ look: [ok(look)], refund: [ok({ refunded: true, duplicate: false, type: 'refund', amountCents: 5500, methodLabel: 'Visa ending 1111', invoiceNumber: 'RF1' }, 201)] });
  await page.cancel();
  assert.match(page.box(), /Ana Alder paid \$60\.00 with Visa ending 1111/);
  assert.match(page.box(), /The \$5 ATA sign-up fee is not refundable\. It stays at the school and is not in this refund\./);
  assert.match(page.box(), /Take off and refund \$55\.00 Take off, keep the payment Keep on the roster/);
  await page.tap('ec-refund', 'Take off and refund $55.00');
  assert.deepEqual(page.order(), ['refund', 'off']);
  assert.equal(page.posts(REFUND)[0].body.amountCents, 5500, 'never the $5');
  // An event with no such fee says nothing about one.
  const plain = await desk({});
  await plain.cancel();
  assert.doesNotMatch(plain.box(), /not refundable|stays at the school/);
});

test('keep the payment takes them off and moves no money; keep on the roster sends nothing', async () => {
  const page = await desk({ off: [ok({ enabled: true, persisted: true, paid: true, refunded: false, paidCents: 5150, paymentCents: 5150, leftCents: 5150, people: 1 })] });
  await page.cancel();
  await page.tap('ec-close', 'Keep on the roster');
  assert.deepEqual([page.box(), page.order()], ['', []]);
  await page.cancel();
  await page.tap('ec-off', 'Take off, keep the payment');
  assert.deepEqual(page.order(), ['off']);
  assert.deepEqual(page.posts(CANCEL)[0].body, {});
  assert.match(page.text(), /Removed from the roster\. \$51\.50 was paid and has not been refunded/);
});

test('somebody who paid nothing comes off at one press, with no window', async () => {
  const page = await desk({ look: [ok(LOOK({ ask: false, refund: null }, null))], off: [ok({ enabled: true, persisted: true, paid: false })] });
  page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
  page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
  await page.settle();
  assert.deepEqual([page.order(), page.box()], [['off'], '']);
  assert.match(page.text(), /Removed from the roster\./);
});

test('a double press is one refund, and the window cannot be closed while it is sent', async () => {
  const page = await desk({});
  await page.cancel();
  page.click('ec-refund'); page.click('ec-refund'); page.click('ec-off'); page.click('ec-close');
  assert.match(page.box(), /Refunding/);
  assert.match(page.html(), /data-act="ec-refund" disabled/);
  await page.settle();
  assert.deepEqual(page.order(), ['refund', 'off']);
});

test('a lost answer says so, keeps them on the roster, and the next press asks with the same number', async () => {
  const page = await desk({ refund: [DOWN, REFUNDED] });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  assert.deepEqual(page.order(), ['refund'], 'nobody is taken off on a guess');
  assert.match(page.box(), /may or may not have gone through\. Press the button again to find out\. It will not refund twice\. Ana Alder is still on the roster\./);
  assert.doesNotMatch(page.box(), /keep the payment|was refunded/);
  await page.tap('ec-refund', 'Check the refund');
  const [first, second] = page.posts(REFUND);
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(page.order(), ['refund', 'refund', 'off']);
  assert.match(page.box(), /is off the roster/);
});

test('a refund that was refused says no money moved and offers to take them off and refund later', async () => {
  const page = await desk({ refund: [no(402, 'refund_refused', 'Authorize.net declined the refund. No money went back.')], off: [ok({ enabled: true, persisted: true, paid: true, refunded: false, told: true })] });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  assert.deepEqual(page.order(), ['refund']);
  assert.match(page.box(), /No money went back\. Ana Alder is still on the roster\./);
  await page.tap('ec-refund', 'Take off and refund');
  const keys = page.posts(REFUND).map(row => row.body.idempotencyKey);
  assert.notEqual(keys[0], keys[1], 'a clear no needs a new request');
  await page.tap('ec-off', 'Take off, refund later');
  assert.deepEqual(page.posts(CANCEL)[0].body, { refundOwed: true });
  assert.match(page.text(), /Their payment was not refunded\. Someone who handles billing has a task about it\./);
});

test('no clear answer from the card network: it is not called refunded, and it cannot be sent again from here', async () => {
  const page = await desk({ refund: [no(502, 'refund_unconfirmed', 'The refund has no clear answer. Look under Charges to check.')], off: [ok({ enabled: true, persisted: true, paid: true, refunded: false, leftCents: 5150, waitingNote: 'A refund of $51.50 has no clear answer yet.' })] });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  assert.match(page.box(), /no clear answer\. Look under Charges to check\. Ana Alder is still on the roster\./);
  assert.doesNotMatch(page.html(), /data-act="ec-refund"/);
  await page.tap('ec-off', 'Take off the roster');
  assert.deepEqual(page.order(), ['refund', 'off']);
  assert.match(page.text(), /Removed from the roster\. A refund of \$51\.50 has no clear answer yet/);
});

test('refunded, and then the roster did not answer: it says both, and the next press moves no money', async () => {
  const page = await desk({ off: [DOWN, ok({ enabled: true, persisted: true, paid: true, refunded: true })] });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  assert.match(page.box(), /\$51\.50.*The CRM did not answer, so Ana Alder may still be on the roster/);
  assert.doesNotMatch(page.html(), /data-act="ec-refund"/);
  await page.tap('ec-off', 'Take off the roster');
  assert.deepEqual(page.order(), ['refund', 'off', 'off']);
  assert.match(page.box(), /Ana Alder is off the roster/);
  // The first try had gone through after all: the CRM says so again, and it is not called a failure.
  const lost = await desk({ off: [DOWN, ok({ enabled: true, persisted: true, already: true, paid: true, refunded: true })] });
  await lost.cancel();
  await lost.tap('ec-refund', 'Take off and refund');
  await lost.tap('ec-off', 'Take off the roster');
  assert.match(lost.box(), /Ana Alder is off the roster/);
  assert.equal(lost.posts(REFUND).length, 1);
});

test('brothers and sisters: only their part is offered, and a part that is still going through can wait for tomorrow', async () => {
  const page = await desk({ look: [ok(LOOK({}, { paymentCents: 15450, people: 3 }))], refund: [no(409, 'not_settled', 'This payment is still going through.')], off: [ok({ enabled: true, persisted: true, paid: true, refunded: false, told: true })] });
  await page.cancel();
  assert.match(page.box(), /It is their part of a \$154\.50 payment for 3 people\. Everybody else stays signed up and paid\./);
  await page.tap('ec-refund', 'Take off and refund $51.50');
  assert.match(page.box(), /still going through, so one person’s part cannot go back yet\. It usually can tomorrow\. Nothing was refunded, and Ana Alder is still on the roster\./);
  assert.doesNotMatch(page.html(), /data-act="ec-refund"/);
  await page.tap('ec-off', 'Take off, refund later');
  assert.deepEqual([page.order(), page.posts(CANCEL)[0].body], [['refund', 'off'], { refundOwed: true }]);
});

test('no refund to choose: the window says why in words and still takes them off', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [LOOK({ refund: null, tells: true, why: 'They paid for this. Refunds are not on your login. The people who can refund get a note about it.' }, null), /Refunds are not on your login/],
    [LOOK({ refund: null, tells: true, why: 'Only an owner can give back cash or a check.' }, { methodLabel: 'Cash', byHand: true }), /paid \$51\.50 in cash on Dec 20\. Only an owner can give back cash/],
    [LOOK({ refund: null, why: 'GymDesk took this payment of $45.00, so it has to be refunded in GymDesk.' }, null), /refunded in GymDesk/],
    [LOOK({ refund: null, why: 'There is nothing left to give back.' }, { refundedCents: 5150, leftCents: 0 }), /All of it was already refunded\. There is nothing left to give back/],
  ];
  for (const [look, says] of cases) {
    const page = await desk({ look: [ok(look)] });
    await page.cancel();
    assert.match(page.box(), says);
    assert.doesNotMatch(page.html(), /data-act="ec-refund"|ec-reason/);
    await page.tap('ec-off', 'Take off the roster');
    assert.deepEqual([page.order(), page.posts(CANCEL)[0].body], [['off'], {}]);
  }
});

test('cash an owner gives back: the money is handed over by a person', async () => {
  const page = await desk({ look: [ok(LOOK({}, { methodLabel: 'Cash', byHand: true }))] });
  await page.cancel();
  assert.match(page.box(), /Hand over the money yourself\. The refund only writes it down\./);
  assert.doesNotMatch(page.box(), /few days/);
});

test('when the CRM does not answer the first question, nothing is changed', async () => {
  for (const [look, says] of [[DOWN, /did not answer\. Nobody was taken off/], [GONE, /not on this roster any more/], [ok(LOOK({ enabled: false })), /sign-ups are turned off/]] as [Reply, RegExp][]) {
    const page = await desk({ look: [look] });
    await page.cancel();
    assert.match(page.text(), says);
    assert.deepEqual([page.order(), page.box()], [[], '']);
  }
});

test('the answer to taking them off is lost: the next press still says what happened to the money', async () => {
  const kept = ok({ enabled: true, persisted: true, already: true, paid: true, refunded: false, told: true, waiting: false, keptCents: 5150, paidCents: 5150, paymentCents: 10300, leftCents: 10300, people: 2 });
  const page = await desk({ look: [ok(LOOK({}, { paymentCents: 10300, people: 2 }))], refund: [no(409, 'not_settled', 'This payment is still going through.')], off: [DOWN, kept] });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  await page.tap('ec-off', 'Take off, refund later');
  assert.match(page.box(), /The CRM did not answer, so Ana Alder may still be on the roster/);
  await page.tap('ec-off', 'Take off, refund later');
  assert.deepEqual(page.posts(CANCEL).map(row => row.body), [{ refundOwed: true }, { refundOwed: true }]);
  assert.match(page.text(), /Removed from the roster\. \$51\.50 was not refunded\. Someone who handles billing has a task about it\./);
});

test('what went back for a brother or sister is not told as theirs', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    // Her part was refunded, and his was kept.
    [{ told: false, keptCents: 5150, refundedCents: 5150, leftCents: 5150 }, /Removed from the roster\. \$51\.50 was paid and has not been refunded\. To give money back/],
    [{ told: true, waiting: false, keptCents: 5150, leftCents: 10300 }, /Removed from the roster\. \$51\.50 was not refunded\. Someone who handles billing/],
    // A login that cannot see money, and their own refund is being looked up.
    [{ told: true, waiting: true, paidCents: undefined, people: undefined }, /Removed from the roster\. Their refund is not finished yet\. Someone who handles billing/],
  ];
  for (const [more, says] of cases) {
    const page = await desk({ off: [ok({ enabled: true, persisted: true, paid: true, refunded: false, paidCents: 5150, paymentCents: 10300, people: 2, ...more })] });
    await page.cancel();
    await page.tap('ec-off', 'Take off, keep the payment');
    assert.match(page.text(), says);
  }
});

const CLINIC = '00000000-0000-4000-8000-0000000000d9';
const MOVED: Reply = { status: 409, body: { error: { code: 'moved', message: 'Ana Alder was moved to Clinic and is signed up there.' }, movedTo: { eventId: CLINIC, eventName: 'Clinic' } } };

test('moved to another event while the window was open: it is never called done, and the window goes along', async () => {
  const there = `/v1/events/${CLINIC}/registrations/${RID}/cancel`;
  const answers = (path: string, method: string): Reply | null => (path === there ? (method === 'GET' ? ok(LOOK({ eventId: CLINIC, eventName: 'Clinic' })) : ok({ enabled: true, persisted: true, paid: true, refunded: true })) : null);
  // Moved after the refund was sent: the money is back, and they are still signed up somewhere.
  const late = await desk({ off: [MOVED], more: answers });
  await late.cancel();
  await late.tap('ec-refund', 'Take off and refund');
  assert.match(late.box(), /Clinic .*\$51\.50.* Ana Alder was moved to Clinic and is signed up there\. Take off Clinic Close/);
  assert.doesNotMatch(late.box(), /off the roster/);
  await late.tap('ec-off', 'Take off Clinic');
  assert.equal(late.posts(there).length, 1);
  assert.match(late.box(), /Ana Alder is off the roster/);
  // Moved before it: nothing was sent, and the question is asked again about the new event.
  const early = await desk({ look: [ok(LOOK()), MOVED], refund: [no(409, 'moved', 'Ana Alder was moved to Clinic while this was open. Nothing was refunded.'), REFUNDED], more: answers });
  await early.cancel();
  // As in a browser, where the box holds its own words.
  early.fields['ec-reason'] = 'Not coming to Winter Camp';
  await early.tap('ec-refund', 'Take off and refund');
  assert.equal(early.posts(REFUND)[0].body.eventId, EVENT);
  assert.match(early.box(), /Take Ana Alder off\? Clinic .*Nothing was refunded\. Reason for the refund \[Not coming to Clinic\].*Take off and refund \$51\.50 Take off, keep the payment/);
  await early.tap('ec-refund', 'Take off and refund');
  assert.equal(early.posts(REFUND)[1].body.eventId, CLINIC);
  assert.equal(early.posts(there).length, 1);
  assert.match(early.box(), /Ana Alder is off the roster/);
  // This login may not open the other event.
  const away = await desk({ off: [{ status: 409, body: { error: { code: 'moved', message: 'Ana Alder was moved to an event at another school and is signed up there.' }, movedTo: null } }] });
  await away.cancel();
  await away.tap('ec-off', 'Take off, keep the payment');
  assert.match(away.box(), /signed up there\. Ask that school to take them off\. Close/);
  assert.doesNotMatch(away.html(), /data-act="ec-off"/);
});

test('while one Cancel is waiting for its answer, no other Cancel can be pressed, and the pressed one says so', async () => {
  const page = await desk({ two: true });
  page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': RID });
  const buttons = () => [...page.html().matchAll(/data-act="roster-cancel"[^>]*data-rid="([^"]+)"( disabled)?>([^<]+)</g)].map(row => [row[1], !!row[2], row[3]]);
  assert.deepEqual(buttons(), [[RID, true, 'Wait…'], [RID2, true, 'Cancel']]);
  await page.settle();
  assert.deepEqual(buttons(), [[RID, false, 'Cancel'], [RID2, false, 'Cancel']]);
});

test('a refund for a sister that is on its way: the window says to wait, and one press looks again', async () => {
  const WAIT = 'A refund for somebody else on this payment is being sent right now. Wait a minute, then look again. Then the $51.50 for Ana Alder can be refunded too. A note about the money goes to Payments to fix.';
  const busy = ok(LOOK({ refund: null, why: WAIT, sending: true, tells: true }, { paymentCents: 10300, people: 2 }));
  const page = await desk({
    look: [ok(LOOK({}, { paymentCents: 10300, people: 2 })), busy, busy, ok(LOOK({}, { paymentCents: 10300, people: 2 }))],
    refund: [no(409, 'refund_waiting', 'A refund of $51.50 is being sent right now. Wait a minute, then look again. Nothing was sent.'), REFUNDED],
  });
  await page.cancel();
  await page.tap('ec-refund', 'Take off and refund');
  assert.match(page.box(), /being sent right now\. Wait a minute, then look again\..* Look again Take off the roster Keep on the roster/);
  assert.doesNotMatch(page.box(), /Authorize\.net|refund later/);
  await page.tap('ec-look', 'Look again');
  assert.match(page.box(), /being sent right now/);
  await page.tap('ec-look', 'Look again');
  assert.deepEqual(page.order(), ['refund'], 'looking sends nothing');
  await page.tap('ec-refund', 'Take off and refund $51.50');
  assert.deepEqual(page.order(), ['refund', 'refund', 'off']);
  assert.match(page.box(), /Ana Alder is off the roster/);
});

test('a card charge with no answer yet is asked about, and it is said again after they are off', async () => {
  const NOTE = 'A card charge of $50.00 to Visa ending 1111 for this spot has no clear answer yet. Look for pos1 in Authorize.net, then answer it under Billing, Charges to check. If it went through and they are off, a note about it goes to Payments to fix.';
  const page = await desk({ look: [ok(LOOK({ refund: null, why: NOTE }, null))], off: [ok({ enabled: true, persisted: true, paid: false, refunded: false, told: false, chargeNote: NOTE })] });
  await page.cancel();
  assert.match(page.box(), /Take Ana Alder off\?.*A card charge of \$50\.00 to Visa ending 1111 for this spot has no clear answer yet\..* Take off the roster Keep on the roster/);
  assert.deepEqual(page.order(), []);
  await page.tap('ec-off', 'Take off the roster');
  assert.match(page.text(), /Removed from the roster\. A card charge of \$50\.00 to Visa ending 1111/);
  // While it is being sent there is something to wait for, and a decline leaves nothing to ask about.
  const soon = await desk({ look: [ok(LOOK({ refund: null, why: 'A card charge of $50.00 for this spot is being sent right now. Wait a minute, then look again.', sending: true }, null)), ok(LOOK({ refund: null, ask: false }, null))] });
  await soon.cancel();
  await soon.tap('ec-look', 'Look again');
  assert.match(soon.box(), /Nothing was paid for this spot\. Take off the roster/);
});
