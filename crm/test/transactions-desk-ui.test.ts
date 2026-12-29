/** The live payment history, the refund dialog, the two owner switches, payment plans, and staff notes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../ui/${name}`, import.meta.url)), 'utf8');
const ROW = {
  paymentRef: '11111111-1111-4111-8111-111111111111', source: 'crm', type: 'payment', status: 'paid', paidOn: '2026-12-01', locationId: 'waunakee',
  memberId: 'm-1', memberName: '<b>Riley</b>', description: 'Hair Bow', kind: 'retail', method: 'Visa ending 1111', priceCents: 2000, taxCents: 110, feeCents: 0,
  amountCents: 2110, invoiceNumber: 'pos1', transactionId: '400', note: '', recordedBy: 'a', refundedCents: 0, waitingCents: 0, refundableCents: 2110, canRefund: true,
};

/** Moved forward by a test that needs a list to get old. */
let clock = 0;
class FakeDate extends Date { static now() { return Date.now() + clock; } }

function boot(file: string, name: string, answer: (path: string, options: any) => any, live = true) {
  const root: any = { scrollTo() {}, crypto: globalThis.crypto };
  const fields: Record<string, { value: string }> = {};
  const toasts: string[] = [];
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const changed: string[] = [];
  vm.runInNewContext(read(file), { globalThis: root, document: { getElementById: (id: string) => fields[id] || null }, URLSearchParams, Intl, Date: FakeDate, Uint8Array, encodeURIComponent });
  const ctx = {
    live, token: () => 'token-1', render() {}, toast: (_kind: string, text: string) => { toasts.push(text); }, memberChanged: (id: string) => { changed.push(id); },
    school: (id: string) => ({ name: 'School ' + id }), schoolId: () => 'waunakee',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toFixed(2),
    api: async (path: string, options: any = {}) => { calls.push({ path, method: options.method || 'GET', body: options.body }); return answer(path, options); },
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const press = async (act: string, attrs: Record<string, string> = {}) => { root[name].handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); };
  const show = async (fn: string, ...args: unknown[]) => { root[name][fn](ctx, ...args); await settle(); return String(root[name][fn](ctx, ...args)); };
  const refund = (about: object): Promise<string> => root[name].openRefund(ctx, about);
  return { show, press, calls, toasts, fields, changed, refund, root };
}

const ok = (body: unknown) => ({ ok: true, status: 200, body });
const listed = (rows: unknown[], more = {}) => ok({ transactions: rows, count: rows.length, limit: 50, offset: 0, totals: null, canExport: false, ...more });
const desk = (post: () => any, row: object = ROW) => boot('transactions-desk.js', 'CrmTransactions', (_path, options) => options.method === 'POST' ? post() : listed([row]));
const openRefund = async (page: ReturnType<typeof desk>, amount = '5', reason = 'Wrong size') => {
  await page.show('page');
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
  page.fields['tx-refund-amount'] = { value: amount };
  page.fields['tx-refund-reason'] = { value: reason };
  await page.press('tx-refund-review');
};
const lists = (page: ReturnType<typeof desk>) => page.calls.filter(call => call.path.startsWith('/v1/billing/transactions?'));
const posts = (page: ReturnType<typeof desk>) => page.calls.filter(call => call.method === 'POST');
/** Long enough to have read what the window just said. */
const read1 = () => { clock += 1000; };

test('a walk-in is named once, with the email they gave', async () => {
  const html = await desk(() => null, { ...ROW, memberId: null, memberName: 'Race Sample (walk-in)', note: 'Walk-in: Race Sample (race@example.test). Promo TEN' }).show('page');
  assert.match(html, /<strong>Race Sample \(walk-in\) · Hair Bow</);
  assert.match(html, /Transaction 400 · Email race@example\.test\. Promo TEN</);
  const plain = await desk(() => null, { ...ROW, memberId: null, memberName: 'Race Sample (walk-in)', note: 'Walk-in: Race Sample' }).show('page');
  assert.match(plain, /Transaction 400</);
  assert.match(await desk(() => null, { ...ROW, note: 'Walk-in: a note' }).show('page'), /Walk-in: a note/);
});

test('the list shows real rows with names escaped, and refund only where the server allows it', async () => {
  const html = await desk(() => null).show('page');
  assert.match(html, /&lt;b>Riley&lt;\/b> · Hair Bow/);
  assert.match(html, /<div class="tx-day"><h2>[^<]*Dec 1[^<]*<\/h2>.*School waunakee · Visa ending 1111 · Paid/s);
  assert.match(html, /Sales tax \$1\.10/);
  assert.match(html, /data-act="tx-refund"/);
  assert.doesNotMatch(html, /spreadsheet|Total collected/);
  assert.doesNotMatch(await desk(() => null, { ...ROW, canRefund: false }).show('page'), /data-act="tx-refund"/);
  const returned = await desk(() => null, { ...ROW, type: 'return', status: 'return', amountCents: -2110, canRefund: false }).show('page');
  assert.match(returned, /Returned by the bank/);
  assert.match(returned, /-\$21\.10/);
  const failed = await boot('transactions-desk.js', 'CrmTransactions', () => ({ ok: false, status: 500, body: null })).show('page');
  assert.match(failed, /did not load/);
});

test('a part refund, one that is waiting, and a GymDesk payment each say what they are', async () => {
  const show = (over: object) => desk(() => null, { ...ROW, ...over }).show('page');
  assert.match(await show({ status: 'partly_refunded', refundedCents: 100 }), /Partly refunded \(\$1\.00 given back\)/);
  assert.match(await show({ status: 'refunded', refundedCents: 2110, canRefund: false }), / · Refunded</);
  assert.match(await show({ waitingCents: 100, waitingNote: 'Authorize.net is holding <it>.', canRefund: false }), /holding &lt;it>\./);
  assert.match(await show({ source: 'gymdesk', paymentRef: null, canRefund: false }), /Taken in GymDesk, so refund it there/);
  assert.doesNotMatch(await show({}), /GymDesk, so refund/);
});

test('a payment found voided ends the refund, and the confirm step says a new charge is canceled', async () => {
  const page = desk(() => ({ ok: false, status: 409, body: { error: { code: 'already_voided', message: 'Already voided. Nothing was sent.' } } }));
  await openRefund(page, '21.10');
  assert.match(await page.show('dialog'), /not settled yet, the charge is canceled instead/);
  // Part of a payment cannot be canceled, so it does not say so.
  await page.press('tx-refund-back');
  page.fields['tx-refund-amount'].value = '5';
  await page.press('tx-refund-review');
  assert.doesNotMatch(await page.show('dialog'), /canceled instead/);
  await page.press('tx-refund-send');
  const html = await page.show('dialog');
  assert.match(html, /Already voided\. Nothing was sent\./);
  assert.doesNotMatch(html, /tx-refund-(send|review|back)/);
});

test('search sends the filters, and paging moves by fifty', async () => {
  const page = boot('transactions-desk.js', 'CrmTransactions', () => listed([ROW], { count: 120, canExport: true, totals: { paidCents: 5000, returnedCents: 1000, netCents: 4000 } }));
  const html = await page.show('page');
  assert.match(html, /120 entries · Paid \$50\.00 · Refunds taken off \$10\.00/);
  assert.match(html, /Total collected<\/span><strong class="tabular">\$40\.00/);
  assert.match(html, /with sales tax and card fees, after refunds/);
  assert.match(html, /spreadsheet/);
  Object.assign(page.fields, { 'tx-from': { value: '2026-12-01' }, 'tx-to': { value: '2026-11-01' }, 'tx-method': { value: 'card' }, 'tx-type': { value: 'returned' }, 'tx-q': { value: ' riley ' } });
  await page.press('tx-live-filter');
  assert.deepEqual(page.toasts, ['The last date is before the first date.']);
  page.fields['tx-to'].value = '2026-12-31';
  await page.press('tx-live-filter');
  await page.show('page');
  assert.equal(page.calls.at(-1)!.path, '/v1/billing/transactions?from=2026-12-01&to=2026-12-31&method=card&type=returned&q=riley&locationId=waunakee&limit=50&offset=0');
  // A list of only refunds has no total collected.
  const back = await page.show('page');
  assert.match(back, /Given back<\/span><strong class="tabular">\$10\.00/);
  assert.doesNotMatch(back, /Total collected|Paid \$/);
  // A list of only payments does not have the refunds in it, so it cannot say Total collected.
  page.fields['tx-type'].value = 'payment';
  await page.press('tx-live-filter');
  const paid = await page.show('page');
  assert.match(page.calls.at(-1)!.path, /type=payment/);
  assert.match(paid, /<span class="meta">Paid<\/span><strong class="tabular">\$50\.00/);
  assert.match(paid, /Refunds are not taken off here\./);
  assert.doesNotMatch(paid, /Refunds taken off|after refunds|\$40\.00|\$10\.00|Total collected<\/span>/);
  await page.press('tx-live-page', { 'data-offset': '50' });
  await page.show('page');
  assert.match(page.calls.at(-1)!.path, /offset=50$/);
});

test('a sale made after the list was opened shows on Search, after a minute, and on the way back from another page', async () => {
  let rows: object[] = [ROW];
  const page = boot('transactions-desk.js', 'CrmTransactions', () => listed(rows));
  await page.show('page');
  assert.equal(lists(page).length, 1);
  const added = async (name: string) => {
    rows = [{ ...ROW, description: name }, ...rows];
    assert.doesNotMatch(await page.show('page'), new RegExp(name));
  };
  await added('First sale');
  await page.press('tx-live-filter');
  assert.match(await page.show('page'), /First sale/);
  assert.equal(lists(page).length, 2);

  await added('Second sale');
  clock += 61_000;
  assert.match(await page.show('page'), /Second sale/);

  await added('Third sale');
  // The page draws the list and then the dialog. Another page draws only the dialog.
  await page.show('dialog');
  assert.match(await page.show('page'), /Third sale/);
  assert.equal(lists(page).length, 4);
});

test('the old rows stay on screen while the list is read again', async () => {
  const answers: Array<(value: unknown) => void> = [];
  const page = boot('transactions-desk.js', 'CrmTransactions', path => path.includes('gymdesk-history') ? { ok: false, status: 403, body: null } : new Promise(resolve => answers.push(resolve)));
  assert.match(await page.show('page'), /Loading payments/);
  answers[0](listed([ROW]));
  await page.show('page');
  await page.press('tx-live-filter');
  assert.match(await page.show('page'), /Checking for new payments[\s\S]*Hair Bow/);
  answers[1](listed([]));
  await page.show('page');
  const html = await page.show('page');
  assert.match(html, /No payments match/);
  assert.doesNotMatch(html, /Checking for new payments/);
});

test('a refund needs an amount and a reason, is confirmed first, and says refunded only after the server does', async () => {
  const page = desk(() => ({ ok: true, status: 201, body: { refunded: true, type: 'refund', amountCents: 500, remainingCents: 1610, recorded: true, receipt: 'off' } }));
  await openRefund(page, '99');
  assert.match(await page.show('dialog'), /most you can give back is \$21\.10/);
  page.fields['tx-refund-amount'].value = '5';
  page.fields['tx-refund-reason'].value = '';
  await page.press('tx-refund-review');
  assert.match(await page.show('dialog'), /Enter a reason/);
  page.fields['tx-refund-reason'].value = 'Wrong <size>';
  await page.press('tx-refund-review');
  const confirm = await page.show('dialog');
  assert.match(confirm, /Give back \$5\.00 to Visa ending 1111\?/);
  assert.match(confirm, /Wrong &lt;size>/);
  assert.equal(posts(page).length, 0);
  await page.press('tx-refund-send');
  const [sent] = posts(page);
  assert.equal(sent.path, `/v1/billing/payments/${ROW.paymentRef}/refund`);
  assert.match(sent.body.idempotencyKey, /^[0-9a-f]{32}$/);
  assert.deepEqual([sent.body.amountCents, sent.body.reason, sent.body.confirm], [500, 'Wrong <size>', true]);
  assert.match(await page.show('dialog'), /\$5\.00 was refunded/);
  assert.deepEqual(page.changed, ['m-1']);
});

test('a dropped connection is sent again under the same number and the amount cannot be changed', async () => {
  let answer: any = { ok: false, status: 0, offline: true, body: null };
  const page = desk(() => answer);
  await openRefund(page);
  await page.press('tx-refund-send');
  const html = await page.show('dialog');
  assert.match(html, /may or may not have gone through/);
  assert.doesNotMatch(html, /tx-refund-back/);
  answer = { ok: false, status: 502, body: { error: { code: 'refund_unconfirmed', message: 'No clear answer.' } } };
  await page.press('tx-refund-send');
  const [first, second] = posts(page);
  assert.equal(first.body.idempotencyKey, second.body.idempotencyKey);
  const unclear = await page.show('dialog');
  assert.match(unclear, /No clear answer/);
  assert.doesNotMatch(unclear, /tx-refund-send|was refunded/);
});

test('after a drop, being signed out or refused keeps the same number until the server answers for it', async () => {
  const answers: any[] = [
    { ok: false, status: 0, offline: true, body: null },
    { ok: false, status: 401, body: { error: { code: 'unauthorized', message: 'Sign in required.' } } },
    { ok: false, status: 403, body: null },
    { ok: false, status: 429, body: null },
    { ok: true, status: 200, body: { refunded: true, type: 'refund', amountCents: 500, remainingCents: 1610, recorded: true, duplicate: true, receipt: 'off' } },
  ];
  const page = desk(() => answers.shift());
  await openRefund(page);
  await page.press('tx-refund-send');
  for (const said of [/Sign in required\. The first try may still have gone through/, /The first try may still/, /The first try may still/]) {
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.match(html, said);
    assert.match(html, /tx-refund-send/);
    assert.doesNotMatch(html, /tx-refund-back|tx-refund-review/);
  }
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /\$5\.00 was refunded/);
  assert.equal(posts(page).length, 5);
  assert.equal(new Set(posts(page).map(call => call.body.idempotencyKey)).size, 1);
});

test('after a drop, a clear no about that number starts a new one', async () => {
  const answers: any[] = [{ ok: false, status: 0, offline: true, body: null }, { ok: false, status: 409, body: { error: { code: 'refund_refused', message: 'That refund did not go through.' } } }];
  const page = desk(() => answers.shift() ?? { ok: false, status: 402, body: null });
  await openRefund(page);
  await page.press('tx-refund-send');
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /Nothing was refunded\.[\s\S]*did not go through[\s\S]*Try again/);
  read1();
  await page.press('tx-refund-send');
  const keys = posts(page).map(call => call.body.idempotencyKey);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test('a payment that could not be looked up says why and that nothing was sent', async () => {
  const page = desk(() => ({ ok: false, status: 409, body: { error: { code: 'status_unknown', message: 'Authorize.net could not look this payment up, so nothing was sent. The record cannot be found.' } } }));
  await openRefund(page);
  await page.press('tx-refund-send');
  const html = await page.show('dialog');
  assert.match(html, /nothing was sent\. The record cannot be found/);
  assert.doesNotMatch(html, /may or may not/);
});

const no = (status: number, code: string, message: string, more = {}) => ({ ok: false, status, body: { ...more, error: { code, message } } });
const yes = (over = {}) => ({ ok: true, status: 201, body: { refunded: true, type: 'refund', amountCents: 500, remainingCents: 1610, recorded: true, receipt: 'off', ...over } });
/** A box on the page that remembers whether it was given the focus. */
const watch = (page: ReturnType<typeof desk>, id: string, value = '') => { const node = { value, focused: 0, focus() { node.focused += 1; } }; page.fields[id] = node; return node; };

test('a refusal has a screen of its own with the reason, takes the focus, and tries again under a new number', async () => {
  const answers: any[] = [no(409, 'status_unknown', 'Authorize.net could not look this <payment> up, so nothing was sent.'), yes()];
  const page = desk(() => answers.shift());
  await openRefund(page);
  const box = watch(page, 'tx-refund-said');
  await page.press('tx-refund-send');
  const html = await page.show('dialog');
  assert.match(html, /<div class="tx-said bad" id="tx-refund-said" role="alert" tabindex="-1"><strong>Nothing was refunded\.<\/strong><p>Authorize\.net could not look this &lt;payment> up, so nothing was sent\.<\/p><p>Wait a minute, then try again\./);
  assert.match(html, /data-act="tx-refund-send">Try again<[\s\S]*data-act="tx-refund-close">Close</);
  // Not the first screen, and not the one that asks.
  assert.doesNotMatch(html, /id="tx-refund-amount"|Refund now|Give back \$/);
  assert.equal(box.focused, 1);
  assert.equal(posts(page).length, 1, 'nothing is sent again by itself');
  read1();
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /class="tx-said ok"[\s\S]*\$5\.00 was refunded/);
  const [first, second] = posts(page);
  assert.notEqual(first.body.idempotencyKey, second.body.idempotencyKey);
  assert.deepEqual([second.body.amountCents, second.body.reason], [500, 'Wrong size']);
  // The window is finished. A late press sends nothing.
  await page.press('tx-refund-send');
  assert.equal(posts(page).length, 2);
});

test('every refusal that is not about the amount has its own screen, and says what to do when the server does not', async () => {
  const cases: Array<[any, RegExp]> = [
    [no(401, 'unauthorized', 'Sign in required.'), /Sign in required\.<\/p><p>You are signed out\. Reload the page and sign in/],
    [no(403, 'refunds_off', 'Card refunds are turned off.'), /Card refunds are turned off\.<\/p><\/div>/],
    [no(409, 'amount_differs', 'Authorize.net has a different amount for this payment.'), /different amount/],
    [no(409, 'reports_not_allowed', 'An administrator can turn it on.'), /turn it on/],
    [no(402, 'refund_refused', 'Authorize.net did not accept the refund.'), /did not accept the refund\.<\/p><p>Look the payment up in Authorize\.net/],
    [{ ok: false, status: 429, body: null }, /The CRM did not say why\.<\/p><p>Wait a minute, then try again\./],
  ];
  for (const [answer, said] of cases) {
    const page = desk(() => answer);
    await openRefund(page);
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.match(html, /Nothing was refunded\./);
    assert.match(html, said);
    assert.match(html, /Try again/);
    assert.doesNotMatch(html, /tx-refund-amount/);
    await page.press('tx-refund-close');
    assert.equal(await page.show('dialog'), '');
    assert.equal(posts(page).length, 1);
  }
});

test('an earlier refund that is not finished has its own screen with Close only, and everything is read again', async () => {
  for (const [code, title, message] of [
    ['refund_waiting', 'An earlier refund is not finished.', 'A refund of $5.00 has no clear answer yet. Nothing was sent.'],
    ['refund_waiting', 'An earlier refund is not finished.', 'Authorize.net is holding a refund of $5.00 for review. Nothing was sent.'],
    ['payment_changed', 'This payment just changed.', '$5.00 of this payment was given back a moment ago. Nothing was sent this time.'],
  ]) {
    const page = desk(() => no(409, code, message));
    let checks = 0;
    page.root.CrmPaymentChecks = { readAgain() { checks += 1; } };
    await openRefund(page);
    const before = lists(page).length;
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.ok(html.includes(`<div class="tx-said warn" id="tx-refund-said" role="alert" tabindex="-1"><strong>${title}</strong><p>${message}</p></div>`), html);
    assert.match(html, /data-act="tx-refund-close">Close</);
    assert.doesNotMatch(html, /Nothing was refunded|Try again|tx-refund-(send|back|review|reload)/);
    await page.press('tx-refund-send');
    assert.equal(posts(page).length, 1);
    await page.show('page');
    assert.deepEqual([checks, page.changed.length, lists(page).length - before], [1, 1, 1]);
  }
});

test('after a drop, another refund that landed first ends this one', async () => {
  const answers: any[] = [{ ok: false, status: 0, offline: true, body: null }, no(409, 'payment_changed', '$5.00 of this payment was given back a moment ago.')];
  const page = desk(() => answers.shift());
  await openRefund(page);
  await page.press('tx-refund-send');
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /This payment just changed\.[\s\S]*given back a moment ago/);
  assert.doesNotMatch(await page.show('dialog'), /tx-refund-send|Press the button again/);
  await page.press('tx-refund-close');
  await page.show('page');
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
  assert.match(await page.show('dialog'), /id="tx-refund-amount"/);
});

test('a refund closed with no answer opens again as the same request until the server settles it', async () => {
  const lost = { ok: false, status: 0, offline: true, body: null };
  const answers: any[] = [lost, no(403, 'refunds_off', 'Off.'), no(502, 'refund_unconfirmed', 'This refund is already being sent.'), yes({ duplicate: true })];
  const page = desk(() => answers.shift());
  const again = () => page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
  await openRefund(page);
  page.fields['tx-refund-amount'] = { value: '21.10' };
  await page.press('tx-refund-send');
  for (const from of ['the list', 'another page', 'the list']) {
    await page.press('tx-refund-close');
    assert.equal(await page.show('dialog'), '');
    await page.show('page');
    if (from === 'the list') await again();
    else assert.equal(await page.refund({ paymentRef: ROW.paymentRef, invoiceNumber: 'pos1', locationId: 'waunakee', amountCents: 2110, reason: 'Party canceled' }), '');
    const html = await page.show('dialog');
    assert.match(html, /We do not know yet if it went through\.[\s\S]*It will not refund twice\.[\s\S]*Give back \$5\.00 to Visa ending 1111\?[\s\S]*Wrong size/, from);
    assert.doesNotMatch(html, /id="tx-refund-amount"|tx-refund-(back|review)/);
    await page.press('tx-refund-send');
  }
  // The first refund landed, and this is its answer.
  assert.match(await page.show('dialog'), /\$5\.00 was refunded/);
  assert.equal(posts(page).length, 4);
  assert.deepEqual([...new Set(posts(page).map(call => [call.body.idempotencyKey, call.body.amountCents, call.body.reason].join()))].length, 1);
  // It is settled, so the next one is a new refund.
  await page.press('tx-refund-close');
  await page.show('page');
  await again();
  assert.match(await page.show('dialog'), /id="tx-refund-amount"/);
});

test('a refund closed with no answer does not hold another payment, or one the server said a clear no to', async () => {
  const other = { ...ROW, paymentRef: '22222222-2222-4222-8222-222222222222' };
  const answers: any[] = [{ ok: false, status: 0, offline: true, body: null }, no(409, 'refund_refused', 'That refund did not go through.')];
  const page = boot('transactions-desk.js', 'CrmTransactions', (_path, options) => options.method === 'POST' ? answers.shift() : listed([ROW, other]));
  const openRow = async (index: number) => { await page.show('page'); await page.press('tx-refund', { 'data-where': 'list', 'data-index': String(index), 'data-ref': [ROW, other][index].paymentRef }); return page.show('dialog'); };
  await openRefund(page);
  await page.press('tx-refund-send');
  await page.press('tx-refund-close');
  assert.match(await openRow(1), /id="tx-refund-amount"/);
  await page.press('tx-refund-close');
  assert.match(await openRow(0), /We do not know yet/);
  await page.press('tx-refund-send');
  await page.press('tx-refund-close');
  assert.match(await openRow(0), /id="tx-refund-amount"/);
});

test('an amount the server refuses goes back to the amount box with the message beside it', async () => {
  for (const [code, message] of [['refund_exceeds_original', 'Only $3.00 of this payment is left to give back.'], ['not_settled', 'You can give back the whole amount now, or part of it tomorrow.'], ['bad_amount', 'Enter an amount to give back.']]) {
    const page = desk(() => no(409, code, message));
    await openRefund(page);
    const box = watch(page, 'tx-refund-amount', '5');
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.match(html, /id="tx-refund-amount"[^>]*aria-describedby="tx-refund-wrong"[^>]*value="5"><\/label><p class="tx-said bad" id="tx-refund-wrong" role="alert">/);
    assert.ok(html.includes(message));
    // What is left is what the server just said, not what the row said before.
    assert.equal(/Up to \$21\.10/.test(html), code !== 'refund_exceeds_original');
    assert.equal(box.focused, 1);
    box.value = '3';
    // The second half of a double press does not take the message away.
    await page.press('tx-refund-review');
    assert.ok((await page.show('dialog')).includes(message));
    read1();
    await page.press('tx-refund-review');
    await page.press('tx-refund-send');
    const [first, second] = posts(page);
    assert.equal(second.body.amountCents, 300);
    assert.notEqual(first.body.idempotencyKey, second.body.idempotencyKey);
  }
});

test('a reason the server refuses can be changed', async () => {
  const page = desk(() => no(400, 'card_not_allowed', 'Leave card numbers out of the reason.'));
  await openRefund(page);
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /Nothing was refunded[\s\S]*Change the reason/);
  read1();
  await page.press('tx-refund-back');
  assert.match(await page.show('dialog'), /id="tx-refund-reason"[^>]*aria-invalid="true"[^>]*><\/label><p class="tx-said bad"[^>]*>Leave card numbers out/);
});

test('an old page offers the reload, unless another payment on it still needs its number', async () => {
  for (const reload of [true, false]) {
    const page = desk(() => no(409, 'old_page', 'There is a new version of the CRM. Reload the page, then try again. Nothing was sent.', { reload }));
    await openRefund(page);
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.match(html, /Nothing was refunded[\s\S]*new version of the CRM/);
    assert.equal(/data-act="tx-refund-reload">Reload the page</.test(html), reload);
    assert.equal(/Try again</.test(html), !reload);
  }
});

test('with no clear answer the screen says so in a box, and the number never changes until there is one', async () => {
  // Whatever comes back after a drop, only an answer about that number may start a new one.
  const vague: any[] = [
    { ok: false, status: 0, offline: true, body: null }, { ok: false, status: 500, body: { error: { code: 'error', message: 'Something went wrong.' } } }, { ok: false, status: 503, body: null }, { ok: false, status: 524, body: null },
    no(409, 'status_unknown', 'Could not look it up.'), no(409, 'refund_waiting', 'Waiting.'), no(409, 'refund_exceeds_original', 'Nothing left.'), no(409, 'not_settled', 'Not settled.'), no(403, 'refunds_off', 'Off.'), no(409, 'old_page', 'New version.', { reload: true }),
  ];
  const answers = [...vague, yes()];
  const page = desk(() => answers.shift());
  await openRefund(page);
  for (let i = 0; i < vague.length; i += 1) {
    await page.press('tx-refund-send');
    const html = await page.show('dialog');
    assert.match(html, /class="tx-said warn"[^>]*role="alert"[^>]*><strong>We do not know yet if it went through\.</);
    assert.match(html, /It will not refund twice/);
    assert.doesNotMatch(html, /Nothing was refunded|Try again<|tx-refund-(back|review|reload)/);
  }
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /\$5\.00 was refunded/);
  assert.equal(new Set(posts(page).map(call => call.body.idempotencyKey)).size, 1);
});

test('pressing twice sends one request', async () => {
  let answer: (value: unknown) => void = () => {};
  const page = desk(() => new Promise(done => { answer = done; }));
  await openRefund(page);
  await page.press('tx-refund-send');
  await page.press('tx-refund-send');
  await page.press('tx-refund-close');
  assert.match(await page.show('dialog'), /disabled>Sending/);
  assert.equal(posts(page).length, 1);
  answer(no(409, 'status_unknown', 'No.'));
  await page.show('dialog');
  // A press that was already on its way when the answer came.
  await page.press('tx-refund-send');
  assert.equal(posts(page).length, 1);
  assert.match(await page.show('dialog'), /Nothing was refunded/);
  read1();
  await page.press('tx-refund-send');
  await page.press('tx-refund-send');
  assert.equal(posts(page).length, 2);
});

test('after all of a party payment went back, the party is pointed to, and only when it is still booked', async () => {
  const PARTY = { ...ROW, memberId: null, kind: 'gn_parties', description: 'Birthday party', partyBooked: true };
  const after = async (row: object, over: object) => {
    const page = desk(() => yes({ type: 'void', amountCents: 2110, remainingCents: 0, ...over }), row);
    await openRefund(page, '21.10');
    await page.press('tx-refund-send');
    return { page, html: await page.show('dialog') };
  };
  const { page, html } = await after(PARTY, {});
  assert.match(html, /charge was canceled before it settled\.<\/p><p>The party is still on the calendar\. Cancel it in Parties to open the time again\.<[\s\S]*data-act="party-list">Open Parties</);
  await page.press('party-list');
  assert.equal(await page.show('dialog'), '', 'the window gets out of the way');
  assert.doesNotMatch((await after(PARTY, { amountCents: 500, remainingCents: 1610 })).html, /on the calendar|party-list/);
  assert.doesNotMatch((await after({ ...PARTY, partyBooked: false }, {})).html, /on the calendar|party-list/);
  assert.doesNotMatch((await after(ROW, {})).html, /on the calendar|party-list/);
});

test('cash is recorded, not sent', async () => {
  const page = desk(() => ({ ok: true, status: 201, body: { refunded: true, type: 'recorded', amountCents: 500, remainingCents: 1610, recorded: true, receipt: 'off' } }), { ...ROW, method: 'Cash' });
  await openRefund(page);
  assert.match(await page.show('dialog'), /only records it. Hand over the money yourself/);
  await page.press('tx-refund-send');
  assert.match(await page.show('dialog'), /is recorded as given back/);
});

test('the switches show the saved answer, and only an owner can press them', async () => {
  const body = { allowCardRefunds: false, checkReturns: true, canChange: true, serverAllowsRefunds: false, returnProblems: [{ account: 'goninja_verona', problem: 'Turn on the Transaction Details API.' }] };
  const page = boot('transactions-desk.js', 'CrmTransactions', (_path, options) => options.method === 'PUT' ? ok({ ...body, allowCardRefunds: true }) : ok(body));
  const before = await page.show('controlsHtml');
  assert.match(before, /School goninjaV could not be checked\. Turn on the Transaction Details API/);
  assert.doesNotMatch(before, /blocked on the server/);
  await page.press('tx-control', { 'data-name': 'allowCardRefunds' });
  assert.deepEqual({ ...page.calls.at(-1)!.body }, { allowCardRefunds: true });
  assert.match(await page.show('controlsHtml'), /still blocked on the server/);
  const other = boot('transactions-desk.js', 'CrmTransactions', () => ok({ ...body, canChange: false }));
  assert.match(await other.show('controlsHtml'), /Only an owner can change these[\s\S]*disabled/);
  await other.press('tx-control', { 'data-name': 'allowCardRefunds' });
  assert.equal(other.calls.length, 1);
  assert.equal(await boot('transactions-desk.js', 'CrmTransactions', () => ({ ok: false, status: 403, body: null })).show('controlsHtml'), '');
  assert.equal(await boot('transactions-desk.js', 'CrmTransactions', () => null, false).show('controlsHtml'), '');
});

const PLAN = { id: 'p1', totalCents: 30000, note: null, status: 'scheduled', payments: [
  { id: 'i1', seq: 1, dueDate: '2020-01-01', amountCents: 10000, status: 'scheduled', paidOn: null, returned: false },
  { id: 'i2', seq: 2, dueDate: '2099-01-01', amountCents: 10000, status: 'paid', paidOn: '2026-12-02', returned: true }] };
const WHO = { id: 'm-1', locationId: 'waunakee' };
const CARDS = [{ id: 'c1', label: 'Visa ending 1111', isDefault: true }];

test('a plan payment is charged again only from a button that says somebody checked the first one', async () => {
  const quote = ok({ charged: false, methodLabel: 'Visa ending 1111', priced: { totalCents: 10300, feeCents: 300 } });
  const unclear = { ok: false, status: 409, body: { charged: false, earlierInvoice: 'onefirst', error: { code: 'earlier_charge_unclear', message: 'An earlier charge has no answer yet. Nothing was charged this time.' } } };
  let charge: any = unclear;
  const page = boot('plan-desk.js', 'CrmPlanDesk', (_path, options) => options.method !== 'POST' ? ok({ plans: [PLAN], enabled: false, canTake: true }) : options.body.quote ? quote : charge);
  await page.show('html', WHO, CARDS);
  await page.press('plan-take', { 'data-id': 'i1', 'data-member': 'm-1' });
  page.fields['plan-take-method'] = { value: 'c1' };
  page.fields['plan-take-category'] = { value: 'events' };
  await page.press('plan-take-quote');
  await page.press('plan-take-send');
  const sent = () => page.calls.filter(call => call.method === 'POST').at(-1)!.body;
  assert.equal(sent().checkedInvoice, undefined);
  assert.match(await page.show('html', WHO, CARDS), /no answer yet[\s\S]*We checked\. Charge \$103\.00 again/);
  charge = { ok: false, status: 402, body: { error: { message: 'Visa ending 1111 was not charged.' } } };
  await page.press('plan-take-send');
  assert.equal(sent().checkedInvoice, 'onefirst');
  await page.press('plan-take-quote');
  assert.match(await page.show('html', WHO, CARDS), /Charge now/);
  await page.press('plan-take-send');
  assert.equal(sent().checkedInvoice, undefined, 'it is not remembered');
});

test('a plan says it charges nobody, and a payment is priced before it is charged', async () => {
  let charge: any = ok({ charged: true, methodLabel: 'Visa ending 1111', priced: { totalCents: 10300, feeCents: 300 } });
  const page = boot('plan-desk.js', 'CrmPlanDesk', (_path, options) => options.method !== 'POST' ? ok({ plans: [PLAN], enabled: false, canTake: true })
    : options.body.quote ? ok({ charged: false, methodLabel: 'Visa ending 1111', priced: { totalCents: 10300, feeCents: 300 } }) : charge);
  const html = await page.show('html', WHO, CARDS);
  assert.match(html, /does not charge anyone by itself/);
  assert.match(html, /Late\. Was due 2020-01-01/);
  assert.match(html, /Paid 2026-12-02 · some or all was given back/);
  assert.doesNotMatch(html, /Make a payment plan/);
  await page.press('plan-take', { 'data-id': 'i1', 'data-member': 'm-1' });
  page.fields['plan-take-method'] = { value: 'c1' };
  page.fields['plan-take-category'] = { value: 'events' };
  await page.press('plan-take-quote');
  assert.match(await page.show('html', WHO, CARDS), /Charge \$103\.00 to Visa ending 1111\?[\s\S]*card fee of \$3\.00/);
  const approved = charge;
  charge = { ok: false, status: 402, body: { error: { message: 'Visa ending 1111 was not charged.' } } };
  await page.press('plan-take-send');
  assert.match(await page.show('html', WHO, CARDS), /was not charged[\s\S]*See the total/);
  await page.press('plan-take-quote');
  charge = approved;
  await page.press('plan-take-send');
  assert.deepEqual({ ...page.calls.filter(call => call.method === 'POST').at(-1)!.body }, { paymentMethodId: 'c1', category: 'events', expectedTotalCents: 10300 });
  assert.deepEqual(page.toasts, ['$103.00 was charged to Visa ending 1111.']);
});

test('closing a plan payment is confirmed with its amount and date, and can be undone', async () => {
  let answer: any = { ok: false, status: 409, body: { error: { message: 'Look it up first.' } } };
  const payments = [...PLAN.payments, { id: 'i3', seq: 3, dueDate: '2020-02-01', amountCents: 10000, status: 'skipped', paidOn: null, returned: false, closedByHand: true }];
  const page = boot('plan-desk.js', 'CrmPlanDesk', (_path, options) => options.method === 'POST' ? answer : ok({ plans: [{ ...PLAN, payments }], enabled: false, canTake: true }));
  await page.show('html', WHO, CARDS);
  await page.press('plan-not-owed', { 'data-id': 'i1', 'data-member': 'm-1' });
  assert.equal(posts(page).length, 0);
  assert.match(await page.show('html', WHO, CARDS), /Mark \$100\.00, due 2020-01-01, as not owed\?/);
  await page.press('plan-close-send');
  assert.match(await page.show('html', WHO, CARDS), /Look it up first/);
  assert.deepEqual(page.toasts, []);
  answer = ok({ closed: true, status: 'skipped' });
  await page.press('plan-close-send');
  assert.deepEqual([posts(page)[1].path, posts(page)[1].body.outcome], ['/v1/installment-plans/payments/i1/close', 'not_owed']);
  assert.deepEqual(page.toasts, ['Marked as not owed.']);
  // Only the one closed by hand has an undo. The one paid by card does not.
  const html = await page.show('html', WHO, CARDS);
  assert.deepEqual([...html.matchAll(/data-act="plan-reopen" data-id="(\w+)"/g)].map(match => match[1]), ['i3']);
  answer = ok({ reopened: true });
  await page.press('plan-reopen', { 'data-id': 'i3', 'data-member': 'm-1' });
  assert.equal(posts(page)[2].path, '/v1/installment-plans/payments/i3/reopen');
  assert.equal(page.toasts.at(-1), 'This payment is open again.');
});

test('the front desk can only mark a plan payment as paid another way', async () => {
  const html = await boot('plan-desk.js', 'CrmPlanDesk', () => ok({ plans: [PLAN], enabled: false, canTake: false })).show('html', WHO, CARDS);
  assert.match(html, /data-act="plan-paid"/);
  assert.doesNotMatch(html, /data-act="plan-(not-owed|take)"/);
  assert.match(html, /Only an owner or a school lead can charge the card/);
});

test('a member with no plan sees nothing while plans are off', async () => {
  assert.equal(await boot('plan-desk.js', 'CrmPlanDesk', () => ok({ plans: [], enabled: false })).show('html', WHO, []), '');
  assert.match(await boot('plan-desk.js', 'CrmPlanDesk', () => ok({ plans: [], enabled: true })).show('html', WHO, []), /Make a payment plan/);
});

test('the sample refund dialog never shows in live mode', () => {
  const root: any = { CrmUi: { dataMode: () => 'live' } };
  vm.runInNewContext(read('refund-desk.js'), { globalThis: root, location: { hash: '#transactions-refund' } });
  const ctx = { esc: String, money: String };
  assert.equal(root.CrmRefundDesk.dialog(ctx) + root.CrmRefundDesk.profilePayments({ id: 'x' }, ctx), '');
  assert.equal(root.CrmRefundDesk.handle('refund-open', { getAttribute: () => '' }, ctx), false);
});

const SCHOOL = { locationId: 'waunakee', completeThrough: '2026-12-19', payments: { from: '2019-01-02', through: '2026-12-19', rows: 10, notLoaded: 0 }, shop: { from: '2020-01-02', through: '2026-12-19', rows: 3, notLoaded: 0, missingList: null } };
const REPORT = {
  months: [
    { locationId: 'waunakee', list: 'payments', month: '2026-11', kind: 'paid', gymdeskCount: 3, gymdeskCents: 9000, gymdeskRefundedCents: 0, crmCount: 3, crmCents: 9000, crmRefundedCents: 0, same: true },
    { locationId: 'waunakee', list: 'payments', month: '2026-12', kind: 'paid', gymdeskCount: 2, gymdeskCents: 6000, gymdeskRefundedCents: 500, crmCount: 1, crmCents: 3000, crmRefundedCents: 0, same: false },
  ],
  differences: [{ problem: 'crm_only', list: 'payments', locationId: 'waunakee', day: '2026-12-02', name: '<img src=x>', invoice: '9<1', transactionId: '400<2', status: 'paid', cents: 3000, crmStatus: 'paid', crmCents: 3000 }],
  differenceCount: 1,
  unattached: [{ list: 'shop', locationId: 'waunakee', day: '2026-12-03', name: '<b>Ari</b>', invoice: '78', transactionId: '', status: 'paid', cents: 500 }], unattachedCount: 240,
  noPayment: [{ memberId: 'm-9', locationId: 'waunakee', name: '<i>Jo</i>', status: 'hold', familyPaid: true }], noPaymentCount: 1,
};
const historyDesk = (answer: (path: string) => any) => boot('transactions-desk.js', 'CrmTransactions', path => path.includes('gymdesk-history') ? answer(path) : listed([ROW]));

test('the page says how far the GymDesk history goes, and the check opens on demand with every name escaped', async () => {
  const page = historyDesk(path => ok({ schools: [SCHOOL], ...(path.includes('detail=1') ? { report: REPORT } : {}) }));
  const closed = await page.show('page');
  assert.match(closed, /GymDesk history loaded through Dec 19, 2026 \(payments from Jan 2, 2019, shop sales from Jan 2, 2020\)/);
  assert.match(closed, /Transaction 400/);
  // Loaded is not the same as checked: this report has 243 things that do not agree.
  assert.doesNotMatch(closed, /history complete|things? to check/);
  assert.equal(page.calls.some(call => call.path.includes('detail=1')), false);
  await page.press('tx-history');
  const open = await page.show('page');
  assert.equal(page.calls.at(-1)!.path, '/v1/billing/gymdesk-history?locationId=waunakee&detail=1');
  assert.match(open, /<strong>243 things to check<\/strong>/);
  assert.match(open, /Months that do not match \(1\).*December 2026 · Payments · Paid/);
  assert.match(open, /In the CRM, not in GymDesk · Dec 2, 2026 · School waunakee/);
  assert.doesNotMatch(open, /20\d\d-\d\d/);
  assert.match(open, /GymDesk 2 · \$60\.00 · \$5\.00 given back · CRM 1 · \$30\.00/);
  assert.match(open, /In the CRM, not in GymDesk/);
  assert.match(open, /Not attached to a student or family \(240\)/);
  assert.match(open, /On hold · Someone else in the family has paid/);
  assert.doesNotMatch(open, /<img|<b>Ari|<i>Jo|9<1|400<2/);
  await page.press('tx-history');
  assert.doesNotMatch(await page.show('page'), /Months that do not match/);
});

test('an unfinished history never says complete, and a login that may not check it sees nothing', async () => {
  const say = async (over: object) => await historyDesk(() => ok({ schools: [{ ...SCHOOL, completeThrough: null, ...over }] })).show('page');
  assert.match(await say({ shop: { ...SCHOOL.shop, missingList: 'online' } }), /not complete: the online shop sales are not loaded/);
  assert.match(await say({ payments: { ...SCHOOL.payments, notLoaded: 2 } }), /not complete: 2 payments could not be read/);
  assert.match(await say({ payments: { ...SCHOOL.payments, from: '2026-12-01', earlier: 40 } }), /not complete: the file starts on Dec 1, 2026 and the CRM has 40 payments from before that/);
  assert.match(await say({ payments: null, shop: null }), /has not been loaded yet/);
  assert.doesNotMatch(await historyDesk(() => ({ ok: false, status: 403, body: null })).show('page'), /GymDesk history/);
});

test('each thing to check opens its student or finds its payment, and a clean check says so', async () => {
  const report = { ...REPORT, differences: [...REPORT.differences, { ...REPORT.differences[0], problem: 'gymdesk_only', name: 'Ann Only', invoice: '55' }] };
  const page = historyDesk(path => ok({ schools: [SCHOOL], ...(path.includes('detail=1') ? { report } : {}) }));
  await page.show('page');
  await page.press('tx-history');
  const open = await page.show('page');
  assert.match(open, /data-act="open-member" data-id="m-9" data-name="&lt;i>Jo&lt;\/i>">Open student/);
  // It is not in the CRM, so its number would find nothing. The person may still have others.
  assert.deepEqual([...open.matchAll(/data-act="tx-history-find" data-q="([^"]*)">([^<]*)/g)].map(found => [found[1], found[2]]),
    [['9&lt;1', 'Find this payment'], ['Ann Only', 'Find this person’s payments'], ['78', 'Find this payment']]);
  Object.assign(page.fields, { 'tx-from': { value: '2026-12-05' }, 'tx-q': { value: 'riley' } });
  await page.press('tx-history-find', { 'data-q': '78' });
  const after = await page.show('page');
  assert.equal(lists(page as any).at(-1)!.path, '/v1/billing/transactions?q=78&locationId=waunakee&limit=50&offset=0');
  assert.deepEqual([page.fields['tx-q'].value, page.fields['tx-from'].value], ['78', '']);
  assert.doesNotMatch(after, /Months that do not match/);
  const clean = historyDesk(path => ok({ schools: [SCHOOL], ...(path.includes('detail=1') ? { report: { months: [], differences: [], differenceCount: 0, unattached: [], unattachedCount: 0, noPayment: [], noPaymentCount: 0 } } : {}) }));
  await clean.show('page');
  await clean.press('tx-history');
  assert.match(await clean.show('page'), /<strong>Nothing to check<\/strong>/);
});

test('a check that does not load says so and can be tried again', async () => {
  let fail = true;
  const page = historyDesk(path => path.includes('detail=1') && fail ? { ok: false, status: 0, body: null } : ok({ schools: [SCHOOL], report: REPORT }));
  await page.show('page');
  await page.press('tx-history');
  assert.match(await page.show('page'), /The check did not load/);
  fail = false;
  await page.press('tx-history-again');
  assert.match(await page.show('page'), /Months that do not match/);
});

test('any payment can be emailed again: to the email on file, or to one staff type', async () => {
  let answer: any = { ok: false, status: 503, body: null };
  const page = desk(() => answer, { ...ROW, canEmail: true });
  assert.match(await page.show('page'), /data-act="tx-receipt"/);
  // The two buttons sit in one row with space between them, so they do not read as one word.
  assert.match(await page.show('page'), /<div class="tx-acts"><button [^\n]*data-act="tx-refund"[^\n]*>Refund<\/button><button [^\n]*data-act="tx-receipt"[^\n]*>Email receipt<\/button><\/div>/);
  assert.doesNotMatch(await desk(() => null).show('page'), /data-act="tx-receipt"/);
  assert.match(readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8'), /\.tx-acts \{ display: flex;[^}]*gap: 0 24px/);
  await page.press('tx-receipt', { 'data-ref': ROW.paymentRef, 'data-about': 'Riley · $21.10' });
  await page.press('tx-receipt-send');
  assert.match(await page.show('dialog'), /may or may not have gone out/);
  answer = ok({ receipt: 'no_email' });
  await page.press('tx-receipt-send');
  assert.match(await page.show('dialog'), /There is no email on file\. Enter an address/);
  page.fields['tx-receipt-to'] = { value: 'kim@example.test' };
  answer = ok({ receipt: 'sent' });
  await page.press('tx-receipt-send');
  assert.match(await page.show('dialog'), /The receipt was emailed to kim@example\.test\./);
  const sent = posts(page);
  assert.equal(sent.at(-1)!.path, `/v1/billing/payments/${ROW.paymentRef}/receipt`);
  assert.deepEqual(sent.map(call => call.body.email), ['', '', 'kim@example.test']);
  assert.equal(new Set(sent.map(call => call.body.sendKey)).size, 1, 'one press of Email receipt is one receipt, even after a dropped answer');
  await page.press('tx-receipt-close');
  assert.equal(await page.show('dialog'), '');
});

test('the refund window opens from another page with the amount and the reason filled in', async () => {
  const about = { paymentRef: ROW.paymentRef, invoiceNumber: 'pos1', locationId: 'goninjaW', amountCents: 1500, reason: 'Party canceled' };
  const open = async (row: object, more = {}) => {
    const page = desk(() => null, { ...ROW, ...row });
    const problem = await page.refund({ ...about, ...more });
    return { page, problem, html: await page.show('dialog') };
  };
  const good = await open({});
  assert.equal(good.problem, '');
  assert.match(good.html, /value="15\.00"/);
  assert.match(good.html, /Party canceled/);
  assert.match(good.page.calls[0].path, /q=pos1/);
  assert.match(good.page.calls[0].path, /locationId=goninjaW/);
  assert.match((await open({}, { amountCents: 99999 })).html, /value="21\.10"/);
  // The other page read this payment before $5 went back: no window, so what is kept is never offered as owed.
  const old = await open({ refundableCents: ROW.amountCents - 500 }, { wentBackCents: 0 });
  assert.match(old.problem, /went back on this payment meanwhile/);
  assert.equal(old.html, '');
  assert.equal((await open({ refundableCents: ROW.amountCents - 500 }, { wentBackCents: 500 })).problem, '');
  assert.match((await open({ paymentRef: 'another' })).problem, /was not found in the payment history/);
  assert.match((await open({ canRefund: false, waitingCents: 100 })).problem, /no clear answer yet/);
  const refused = await open({ canRefund: false });
  assert.match(refused.problem, /cannot be refunded here/);
  assert.equal(refused.html, '');
});

test('a payment for several people says whose money went back already, and one that changed while the window was open is not refunded again', async () => {
  let answer: any = { ok: false, status: 0, offline: true, body: null };
  const page = desk(() => answer, { ...ROW, wentBackFor: ['$51.50 for Winter Camp, <b>Riley</b>'] });
  await page.show('page');
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
  assert.match(await page.show('dialog'), /Already given back: \$51\.50 for Winter Camp, &lt;b>Riley&lt;\/b>\./);
  page.fields['tx-refund-amount'] = { value: '5' };
  page.fields['tx-refund-reason'] = { value: 'Note' };
  await page.press('tx-refund-review');
  await page.press('tx-refund-send');
  assert.equal(posts(page)[0].body.wentBackCents, 0, 'the server is told what this window said had gone back');
  answer = { ok: false, status: 409, body: { error: { code: 'changed', message: '$5.00 went back meanwhile. Look again. Nothing was sent.' } } };
  await page.press('tx-refund-send');
  const html = await page.show('dialog');
  assert.match(html, /\$5\.00 went back meanwhile\. Look again\./);
  assert.doesNotMatch(html, /tx-refund-(send|review|back)|Press the button again/);
  const before = lists(page).length;
  await page.press('tx-refund-close');
  await page.show('page');
  assert.equal(lists(page).length, before + 1, 'the list is read again, so the next window is right');
});

test('a tournament payment for two people: staff say who the money is for, and a package after its first date is not offered', async () => {
  const people = [{ lineNo: 1, name: 'Riley <i>Sample', paidCents: 12000, wentBackCents: 0, leftCents: 12000, held: true }, { lineNo: 2, name: 'Morgan Sample', paidCents: 6000, wentBackCents: 0, leftCents: 6000, held: false }];
  const row = { ...ROW, kind: 'event', amountCents: 18000, refundableCents: 18000, people };
  const open = async (more: object) => {
    const page = desk(() => ({ ok: true, status: 201, body: { ok: true, status: 'refunded' } }), { ...row, ...more });
    await page.show('page');
    await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
    return page;
  };
  const both = await open({ people: people.map(one => ({ ...one, held: false })) });
  let html = await both.show('page') + await both.show('dialog');
  assert.match(html, /Who is this for\?.*Riley &lt;i>Sample.*\$120\.00 is for this person.*Morgan Sample.*The whole payment/s);
  assert.doesNotMatch(html, /tx-refund-amount|<i>Sample/, 'the amount comes after the person');
  await both.press('tx-refund-part', { 'data-id': '2' });
  html = await both.show('dialog');
  assert.match(html, /id="tx-refund-amount"[^>]*value="60\.00".*Up to \$60\.00/s);
  both.fields['tx-refund-amount'] = { value: '25' };
  both.fields['tx-refund-reason'] = { value: 'Cannot come' };
  await both.press('tx-refund-review');
  assert.match(await both.show('dialog'), /For Morgan Sample\./);
  await both.press('tx-refund-send');
  assert.deepEqual([posts(both)[0].body.lineNo, posts(both)[0].body.amountCents], [2, 2500]);

  html = await (await open({})).show('dialog');
  assert.match(html, /A 2-tournament package cannot be refunded after the first tournament\./);
  assert.match(html, /value="60\.00"/, 'the only person left is picked');
  assert.doesNotMatch(html, /data-id="1"|The whole payment|\$120\.00 is for this person/);
  assert.doesNotMatch(await (await open({ people: undefined })).show('dialog'), /Who is this for/, 'an older API');
});

test('any other event payment for two people: the one who is off the list is picked with that part, and any amount can still be typed', async () => {
  const people = [{ lineNo: 1, name: 'Riley Sample', paidCents: 3602, wentBackCents: 0, leftCents: 3602, held: false, off: true }, { lineNo: 2, name: 'Morgan Sample', paidCents: 3601, wentBackCents: 0, leftCents: 3601, held: false, off: false }];
  const row = { ...ROW, kind: 'event', amountCents: 7203, refundableCents: 7203, people };
  const open = async (more: object) => {
    const page = desk(() => ({ ok: true, status: 201, body: { ok: true, status: 'refunded' } }), { ...row, ...more });
    await page.show('page');
    await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': ROW.paymentRef });
    return page;
  };
  const page = await open({});
  let html = await page.show('dialog');
  assert.match(html, /Who is this for\?.*Riley Sample<\/strong><span>Off the list already\. \$36\.02 is for this person\..*Morgan Sample<\/strong><span>\$36\.01 is for this person\..*The whole payment.*Another amount/s);
  assert.match(html, /class="tx-part on"[^>]*data-id="1"/);
  assert.match(html, /id="tx-refund-amount"[^>]*value="36\.02".*Up to \$36\.02/s);
  page.fields['tx-refund-reason'] = { value: 'Could not come' };
  await page.press('tx-refund-review');
  assert.match(await page.show('dialog'), /Give back \$36\.02.*For Riley Sample\./s);
  await page.press('tx-refund-send');
  assert.deepEqual([posts(page)[0].body.lineNo, posts(page)[0].body.amountCents, posts(page)[0].body.everybody], [1, 3602, undefined]);

  // Another amount: no person is sent, so the server spreads it as it always did.
  const any = await open({});
  await any.press('tx-refund-part', { 'data-id': 'any' });
  html = await any.show('dialog');
  assert.match(html, /class="tx-part on"[^>]*data-id="any"/);
  assert.match(html, /id="tx-refund-amount"[^>]*value="".*Up to \$72\.03/s);
  any.fields['tx-refund-amount'] = { value: '40' };
  any.fields['tx-refund-reason'] = { value: 'A part' };
  await any.press('tx-refund-review');
  await any.press('tx-refund-send');
  assert.deepEqual([posts(any)[0].body.lineNo, posts(any)[0].body.amountCents], [undefined, 4000]);

  // Everybody still comes: the window opens as it always did, with what is left, and nobody is picked for them.
  html = await (await open({ people: people.map(one => ({ ...one, off: false })) })).show('dialog');
  assert.match(html, /class="tx-part on"[^>]*data-id="any"/);
  assert.match(html, /id="tx-refund-amount"[^>]*value="72\.03"/);
  // Both are off: a person says who it is for.
  html = await (await open({ people: people.map(one => ({ ...one, off: true })) })).show('dialog');
  assert.match(html, /class="tx-part on"[^>]*data-id="any"/);
  // A tournament never takes another amount.
  html = await (await open({ people: people.map(({ off, ...one }) => one) })).show('dialog');
  assert.doesNotMatch(html, /Another amount|tx-refund-amount/);
});
