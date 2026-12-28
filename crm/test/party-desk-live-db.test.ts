/**
 * The real party page and the real refund window against the real staff API, with a pretend
 * Authorize.net. Also: a party brought over from GymDesk on the staff page, the host page, and the website.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { bringOverSql, planBringOver } from '../src/party-bring-over.ts';
import { allowRefunds, gateway, pool } from './money-desk.ts';
import { addSlot, ask, BASE, clearParties, closeParties, code, front, instructor, lead, ledger, lvlupLead, openParties, owner, parties, pay, slotRow, token } from './party-desk.ts';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

/** The page for one login. Every request goes to the real dispatcher. */
function open(who: string) {
  const root: any = {
    crypto: globalThis.crypto, scrollTo() {}, setTimeout: () => 0, navigator: {},
    sessionStorage: (() => { const rows: Record<string, string> = {}; return { getItem: (key: string) => rows[key] ?? null, setItem: (key: string, value: string) => { rows[key] = value; }, removeItem: (key: string) => { delete rows[key]; } }; })(),
  };
  const fields: Record<string, any> = {};
  const calls: string[] = [];
  const toasts: string[] = [];
  const context = vm.createContext({ globalThis: root, document: { getElementById: (id: string) => fields[id] || null, activeElement: null }, Date, Intl, Uint8Array, URLSearchParams, encodeURIComponent });
  for (const file of ['transactions-desk.js', 'party-desk.js']) vm.runInContext(read('../ui/' + file), context);
  const ctx: any = {
    live: true, known: true, allowed: null, shown: true, inView: () => true, can: () => true, mayBill: true, mayTake: true, token: () => 'token-1', render() {}, memberChanged() {},
    toast: (_kind: string, text: string) => { toasts.push(text); }, school: (id: string) => ({ name: id === 'goninjaV' ? 'Go Ninja Verona' : 'Go Ninja Waunakee' }), schoolId: () => 'goninjaW',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    loadAccept: async () => ({ dispatchData: (_data: unknown, done: (out: unknown) => void) => done({ messages: { resultCode: 'Ok' }, opaqueData: token }) }),
    api: async (path: string, options: any = {}) => {
      calls.push(`${options.method || 'GET'} ${path.split('?')[0]}`);
      const reply = await ask(who, options.method || 'GET', path, options.body && JSON.parse(JSON.stringify(options.body)));
      return { ok: reply.status < 300, status: reply.status, body: JSON.parse(JSON.stringify(reply.body)), offline: false };
    },
  };
  const html = () => root.CrmPartyDesk.page(ctx) + root.CrmPartyDesk.dialog(ctx) + root.CrmTransactions.dialog(ctx);
  let waiting = 0;
  const api = ctx.api;
  ctx.api = (...args: unknown[]) => { waiting += 1; return api(...args).finally(() => { waiting -= 1; }); };
  const settle = async () => { for (let quiet = 0; quiet < 3;) { await new Promise(resolve => setTimeout(resolve, 5)); quiet = waiting ? 0 : quiet + 1; if (!waiting) html(); } return html(); };
  return {
    html, settle, fields, calls, toasts, ctx, tx: root.CrmTransactions,
    press: async (act: string, attrs: Record<string, string> = {}) => {
      const node = { getAttribute: (key: string) => attrs[key] ?? null };
      if (!root.CrmPartyDesk.handle(act, node, ctx)) root.CrmTransactions.handle(act, node, ctx);
      return settle();
    },
    type: (id: string, value: string | boolean) => root.CrmPartyDesk.onInput(typeof value === 'boolean' ? { id, checked: value } : { id, value }, ctx),
  };
}
type Page = ReturnType<typeof open>;

const monthsTo = async (page: Page, slotId: string) => {
  await page.settle();
  for (let i = 0; i < 14 && !page.html().includes(`data-id="${slotId}"`); i += 1) await page.press('pd-month', { 'data-n': '1' });
  return page.html();
};
const fill = (page: Page) => {
  for (const [id, value] of Object.entries({ hostName: 'Jordan Sample', hostPhone: '608-555-0123', hostEmail: 'jordan@example.test', childFirst: 'Riley', childLast: 'Sample', childAge: '7', children: '14' })) page.type('pd-b-' + id, value);
  for (const [id, value] of Object.entries({ 'pd-pan': '4111' + '1111'.repeat(3), 'pd-exp': '12/39', 'pd-cvv': '123', 'pd-zip': '53597' })) page.fields[id] = { value, focus() {} };
};
const bookBy = async (page: Page, slotId: string) => {
  await monthsTo(page, slotId);
  await page.press('pd-time', { 'data-id': slotId });
  await page.press('pd-book');
  fill(page);
};

before(() => openParties('crm_party_desk_live'));
after(closeParties);
beforeEach(clearParties);

test('the desk takes a card, the party opens, and a canceled party stays owed until the refund went through', async () => {
  const slot = await addSlot(30);
  const later = await addSlot(37);
  const desk = open(front);
  await bookBy(desk, slot);
  assert.match(desk.html(), /Take \$307\.67/);
  const html = await desk.press('pd-pay');
  assert.match(html, /The party is booked and paid\. Party number pty/);
  assert.match(html, /Paid \$307\.67 by Visa ending 1111/);
  assert.match(html, /pd-guest-link/);
  assert.doesNotMatch(html, /data-act="pd-(move|cancel)"/);
  assert.deepEqual([(await parties()).length, gateway.moneySent().length], [1, 1]);
  const id = (await parties())[0].id;

  const manager = open(lead);
  await monthsTo(manager, id);
  await manager.press('pd-party', { 'data-id': id });
  await manager.press('pd-move');
  assert.match(manager.html(), new RegExp(`option value="${later}"`));
  manager.type('pd-s-slot', later);
  manager.type('pd-s-old-open', 'open');
  assert.match(await manager.press('pd-move-save'), /Moved to /);
  assert.deepEqual([(await slotRow(slot)).status, (await slotRow(later)).status], ['open', 'closed']);

  await allowRefunds();
  const boss = open(owner);
  await monthsTo(boss, id);
  await boss.press('pd-party', { 'data-id': id });
  assert.match(await boss.press('pd-cancel'), /All of the \$307\.67 goes back/);
  boss.type('pd-s-reason', 'Family is sick');
  boss.type('pd-s-old-open', 'open');
  const canceled = await boss.press('pd-cancel-save');
  assert.match(canceled, /still has to be refunded\. No money has moved yet/);
  assert.equal(gateway.moneySent().length, 1);
  const ref = /data-act="pd-refund" data-ref="([^"]+)" data-cents="30767"/.exec(canceled)![1];
  const windowHtml = await boss.press('pd-refund', { 'data-ref': ref, 'data-cents': '30767' });
  assert.match(windowHtml, /value="307\.67"/);
  await boss.press('tx-refund-close');
  assert.match(await boss.settle(), /Still to give back: \$307\.67/);
  await boss.press('pd-refund', { 'data-ref': ref, 'data-cents': '30767' });
  boss.fields['tx-refund-amount'] = { value: '307.67' };
  boss.fields['tx-refund-reason'] = { value: 'Party canceled' };
  await boss.press('tx-refund-review');
  await boss.press('tx-refund-send');
  await boss.press('tx-refund-close');
  assert.doesNotMatch(await boss.settle(), /Still to give back/);
  assert.equal((await ledger()).reduce((sum, row) => sum + Number(row.amount_cents) + Number(row.fee_cents), 0), 0);
});

test('all of a booked party paid back from the payment history leaves the party, says so, and opens Parties', async () => {
  const slot = await addSlot(30);
  await pay(slot);
  await allowRefunds();
  const row = async () => (await ask(owner, 'GET', '/v1/billing/transactions?locationId=goninjaW')).body.transactions.find((item: any) => item.type === 'payment');
  const paid = await row();
  assert.equal(paid.partyBooked, true);
  const boss = open(owner);
  await boss.tx.openRefund(boss.ctx, { paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber, locationId: 'goninjaW', amountCents: paid.amountCents, reason: 'Family asked' });
  await boss.press('tx-refund-review');
  gateway.reports = 'drop';
  const refused = await boss.press('tx-refund-send');
  assert.match(refused, /Nothing was refunded\.<\/strong><p>Authorize\.net could not look this payment up/);
  assert.equal(gateway.moneySent().length, 1, 'only the payment');
  gateway.reports = 'on';
  // A press this soon after a refusal is the other half of a double press.
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.match(await boss.press('tx-refund-send'), /\$307\.67 charge was canceled[\s\S]*The party is still on the calendar\. Cancel it in Parties to open the time again\./);
  assert.equal(gateway.moneySent().length, 2);
  assert.deepEqual([(await parties())[0].status, (await slotRow(slot)).status], ['booked', 'closed'], 'nothing canceled the party');
  // Once somebody cancels it, a payment is no longer for a booked party.
  await pool.query(`update party_bookings set status = 'canceled'`);
  assert.equal((await row()).partyBooked, false);
});

test('a part refund whose answer was lost is asked about again, and goes back once', async () => {
  const slot = await addSlot(33);
  await pay(slot);
  await allowRefunds();
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const paid = (await ask(owner, 'GET', '/v1/billing/transactions?locationId=goninjaW')).body.transactions.find((item: any) => item.type === 'payment');
  const about = { paymentRef: paid.paymentRef, invoiceNumber: paid.invoiceNumber, locationId: 'goninjaW', amountCents: 500, reason: 'Family asked' };
  const before = gateway.moneySent().length;
  // Authorize.net is slow, and the connection to the page drops while it works.
  const real = globalThis.fetch;
  let go!: () => void; let used = false;
  const gate = new Promise<void>(resolve => { go = resolve; });
  globalThis.fetch = (async (url: any, init: any) => {
    const reply = await real(url, init);
    if (!used && String(init?.body).includes('getTransactionDetailsRequest')) { used = true; await gate; }
    return reply;
  }) as typeof fetch;
  try {
    const boss = open(owner);
    const api = boss.ctx.api;
    let first: Promise<any> = Promise.resolve();
    boss.ctx.api = async (path: string, options: any = {}) => {
      if (options.method !== 'POST') return api(path, options);
      first = ask(owner, 'POST', path, JSON.parse(JSON.stringify(options.body)));
      return { ok: false, status: 0, offline: true, body: null };
    };
    await boss.tx.openRefund(boss.ctx, about);
    await boss.press('tx-refund-review');
    assert.match(await boss.press('tx-refund-send'), /We do not know yet if it went through/);
    boss.ctx.api = api;
    await boss.press('tx-refund-close');
    assert.equal(await boss.tx.openRefund(boss.ctx, about), '');
    assert.match(boss.html(), /We do not know yet if it went through\.[\s\S]*Give back \$5\.00/);
    assert.match(await boss.press('tx-refund-send'), /\$5\.00 was refunded/);
    go();
    assert.deepEqual([(await first).status, (await first).body.duplicate], [200, true], 'the first press gets the one refund as its answer too');
  } finally { globalThis.fetch = real; }
  assert.equal(gateway.moneySent().length - before, 1);
  // A page that never knew about a refund with no answer.
  gateway.answer = 'drop';
  const other = open(owner);
  await other.tx.openRefund(other.ctx, about);
  await other.press('tx-refund-review');
  const late = open(owner);
  await late.tx.openRefund(late.ctx, about);
  await late.press('tx-refund-review');
  await other.press('tx-refund-send');
  gateway.answer = 'approve';
  const said = await late.press('tx-refund-send');
  assert.match(said, /An earlier refund is not finished\.<\/strong><p>A refund of \$5\.00 has no clear answer yet/);
  assert.doesNotMatch(said, /Nothing was refunded|Try again|tx-refund-send/);
  assert.equal(gateway.moneySent().length - before, 2, 'the one with no answer, and nothing from the other page');
});

test('a part refund before settlement is refused in the server words and stays owed', async () => {
  const slot = await addSlot(16);
  const desk = open(owner);
  await bookBy(desk, slot);
  await desk.press('pd-pay');
  await allowRefunds();
  assert.match(await desk.press('pd-cancel'), /\$100\.00 is kept/);
  desk.type('pd-s-reason', 'Family is sick');
  desk.type('pd-s-old-closed', 'closed');
  const [, ref, cents] = /data-act="pd-refund" data-ref="([^"]+)" data-cents="(\d+)"/.exec(await desk.press('pd-cancel-save'))!;
  assert.equal(cents, '20767');
  await desk.press('pd-refund', { 'data-ref': ref, 'data-cents': cents });
  desk.fields['tx-refund-amount'] = { value: '207.67' };
  desk.fields['tx-refund-reason'] = { value: 'Party canceled' };
  await desk.press('tx-refund-review');
  assert.match(await desk.press('tx-refund-send'), /settle/i);
  await desk.press('tx-refund-close');
  assert.match(await desk.settle(), /Still to give back: \$207\.67/);
});

test('two people take the same time: the second keeps the form and nothing is charged for it', async () => {
  const slot = await addSlot(30);
  const other = await addSlot(31);
  const slow = open(front);
  await bookBy(slow, slot);
  assert.equal((await pay(slot)).status, 200);
  const html = await slow.press('pd-pay');
  assert.match(html, /Someone just booked that time\. Nothing was charged/);
  assert.match(html, /value="Jordan Sample"/);
  assert.equal(gateway.moneySent().length, 1);
  slow.type('pd-b-slot', other);
  await slow.settle();
  assert.match(await slow.press('pd-pay'), /The party is booked and paid/);
  assert.equal(gateway.moneySent().length, 2);
});

test('a declined card books nothing, and a dropped answer is being checked with no way to charge again', async () => {
  const slot = await addSlot(30);
  const desk = open(front);
  await bookBy(desk, slot);
  gateway.answer = 'decline';
  assert.match(await desk.press('pd-pay'), /Your card was not charged/);
  assert.equal((await slotRow(slot)).status, 'open');
  fill(desk);
  gateway.answer = 'drop';
  const html = await desk.press('pd-pay');
  assert.match(html, /This payment is being checked\. Do not charge again\./);
  assert.doesNotMatch(html, /data-act="pd-pay"/);
  await desk.press('pd-leave');
  assert.match(await monthsTo(desk, slot), /A payment is being checked/);
});

test('times, the switch, and who sees what', async () => {
  const boss = open(owner);
  await boss.settle();
  await boss.press('pd-add');
  const day = (await pool.query(`select to_char((now() at time zone 'America/Chicago')::date + 20, 'YYYY-MM-DD') as day`)).rows[0].day;
  boss.type('pd-s-date', day);
  boss.type('pd-s-time', '13:00');
  assert.match(await boss.press('pd-add-once'), /Added: /);
  const slot = (await pool.query(`select id from party_slots`)).rows[0].id;
  await boss.press('pd-add');
  boss.type('pd-s-date', day);
  boss.type('pd-s-time', '14:00');
  assert.match(await boss.press('pd-add-once'), /too close to that one\. A party is 1 hour 45 minutes/);
  await boss.press('pd-close');
  await boss.press('pd-time', { 'data-id': slot });
  boss.type('pd-s-note', 'Snow');
  await boss.press('pd-time-close');
  assert.match(boss.html(), /Snow/);
  await boss.press('pd-time', { 'data-id': slot });
  await boss.press('pd-time-open');
  assert.equal((await slotRow(slot)).status, 'open');
  assert.match(await boss.press('pd-panel'), /\$299\.00/);
  await boss.press('pd-switch', { 'data-on': '0' });
  await boss.press('pd-switch-save');
  assert.equal((await ask('', 'GET', `${BASE}/open-times?locationId=goninjaW`)).body.on, false);
  await boss.press('pd-time', { 'data-id': slot });
  await boss.press('pd-time-close');
  await boss.press('pd-switch', { 'data-on': '1' });
  assert.match(await boss.press('pd-switch-save'), /No party times are open here/);
  await boss.press('pd-close');
  boss.type('pd-w-text', 'Exactly these words.');
  await boss.press('pd-waiver');
  assert.match(await boss.settle(), /Now in use: /);

  const coach = open(instructor);
  assert.doesNotMatch(await coach.settle(), /Booking on the website|Add times|did not load/);
  assert.match(await open(lvlupLead).settle(), /not ready yet/);
});

test('a party brought over from GymDesk opens on the staff page and the host page, and its time cannot be sold', async () => {
  const asOf = '2026-12-26';
  const plan = planBringOver({ locationId: 'goninjaW', csv: read('./fixtures/party-bring-over/goninjaW.csv'), times: JSON.parse(read('./fixtures/party-bring-over/times.json')), asOf });
  await pool.query(bringOverSql(plan));
  const [row] = (await pool.query(`select b.id, b.slot_id, b.host_code from party_bookings b where b.child_name = 'Mia'`)).rows;
  const desk = open(front);
  await monthsTo(desk, row.id);
  const html = await desk.press('pd-party', { 'data-id': row.id });
  assert.match(html, /Paid in GymDesk/);
  assert.doesNotMatch(html, /Refund|\$\d/);
  const page = await ask('', 'GET', `${BASE}/host/${row.host_code}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(JSON.stringify(page.body), /totalCents":\d/);
  assert.deepEqual(code(await pay(row.slot_id)), [409, 'slot_taken']);
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await ledger()).length, 0);
});

test('an owner is told when card refunds are off, and the family sees that the party is canceled', async () => {
  const slot = await addSlot(30);
  const key = 'press-of-pay-canceled';
  assert.equal((await pay(slot, { key })).status, 200);
  const id = (await parties())[0].id;
  await pool.query(`update payment_controls set allow_card_refunds = false`);
  const boss = open(owner);
  await monthsTo(boss, id);
  await boss.press('pd-party', { 'data-id': id });
  await boss.press('pd-cancel');
  boss.type('pd-s-reason', 'Family is sick');
  boss.type('pd-s-old-open', 'open');
  assert.match(await boss.press('pd-cancel-save'), /Card refunds are turned off\. An owner can turn them on in Billing/);
  await boss.press('pd-close');
  assert.match(await boss.settle(), /Card refunds are turned off/);
  assert.doesNotMatch(boss.html(), /Ask an owner or manager|data-act="pd-refund"/);
  const seen = (await ask('', 'GET', `${BASE}/orders/${key}`)).body.confirmation;
  assert.deepEqual([seen.canceled, seen.date, seen.guestLink, seen.hostLink, seen.receiptEmail], [true, null, null, null, null]);
});

test('refunded in Transactions first and canceled on the board second: the $100 stays, and nothing asks for it again', async () => {
  const slot = await addSlot(16);
  assert.equal((await pay(slot)).status, 200);
  await allowRefunds();
  for (const txn of gateway.transactions.values()) txn.status = 'settledSuccessfully';
  const id = (await parties())[0].id;
  const boss = open(owner);
  await monthsTo(boss, id);
  await boss.press('pd-party', { 'data-id': id });
  const back = await ask(owner, 'POST', `/v1/billing/payments/${(await ledger())[0].payment_ref}/refund`, { confirm: true, amountCents: 20767, reason: 'Party canceled', idempotencyKey: 'refund-then-cancel-1' });
  assert.ok(back.status < 300, JSON.stringify(back.body));
  assert.match(await boss.press('pd-cancel'), /\$100\.00 is kept\. \$207\.67 was already given back\. Nothing more is owed\./);
  boss.type('pd-s-reason', 'Family is sick');
  boss.type('pd-s-old-open', 'open');
  assert.match(await boss.press('pd-cancel-save'), /\$207\.67 was already given back\. Nothing more is owed\./);
  await boss.press('pd-close');
  assert.doesNotMatch(await boss.settle(), /data-act="pd-refund"|Still to give back/);
  assert.equal((await ledger()).reduce((sum, row) => sum + Number(row.amount_cents) + Number(row.fee_cents), 0), 10000);
});
