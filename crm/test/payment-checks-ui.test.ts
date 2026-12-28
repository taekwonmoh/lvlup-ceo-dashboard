/** The two payment panels: charges to check, and payments to look at. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(fileURLToPath(new URL('../ui/payment-checks.js', import.meta.url)), 'utf8');
const CHARGE = {
  key: 'pos-sale-1', chargedAt: '2026-12-01T18:00:00Z', locationId: 'waunakee', memberName: '<b>Riley</b>', amountCents: 2110,
  description: 'Hair Bow', methodLabel: 'Visa ending 1111', invoiceNumber: 'pos123', kind: 'unclear', reason: '', transactionId: null, canSettle: true,
};

function boot(answer: (path: string, options?: any) => any, live = true) {
  const root: any = { CrmUi: { school: (id: string) => ({ name: id === 'waunakee' ? 'Waunakee' : '' }) } };
  const field = { value: '', key: '', getAttribute: () => field.key };
  const clock = { now: 1_000_000 };
  const toasts: string[] = [];
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  vm.runInNewContext(source, { globalThis: root, document: { getElementById: () => field }, Date: class extends Date { static now() { return clock.now; } }, encodeURIComponent });
  const ctx = {
    live, token: () => 'token-1', render() {}, toast: (_kind: string, text: string) => { toasts.push(text); },
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: async (path: string, options: any = {}) => { calls.push({ path, method: options.method || 'GET', body: options.body }); return answer(path, options); },
  };
  const press = async (act: string, attrs: Record<string, string> = {}) => {
    root.CrmPaymentChecks.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx);
    await new Promise(resolve => setImmediate(resolve));
  };
  const show = async (panel: 'chargesHtml' | 'tasksHtml') => {
    root.CrmPaymentChecks[panel](ctx);
    await new Promise(resolve => setImmediate(resolve));
    return String(root.CrmPaymentChecks[panel](ctx));
  };
  return { show, press, calls, toasts, field, clock };
}

test('unclear charges are listed with their names escaped, and nothing shows when there are none', async () => {
  const page = boot(() => ({ ok: true, body: { charges: [CHARGE] } }));
  const html = await page.show('chargesHtml');
  assert.match(html, /&lt;b>Riley/);
  assert.doesNotMatch(html, /<b>Riley/);
  assert.match(html, /\$21\.10/);
  assert.match(html, /Waunakee · Visa ending 1111 · Hair Bow/);
  assert.match(html, /Invoice number pos123/);
  assert.equal(await boot(() => ({ ok: true, body: { charges: [] } })).show('chargesHtml'), '');
  assert.equal(await boot(() => ({ ok: false, status: 403, body: null })).show('chargesHtml'), '');
  assert.match(await boot(() => ({ ok: false, status: 500, body: null })).show('chargesHtml'), /did not load/);
  const offline = boot(() => { throw new Error('should not be called'); }, false);
  assert.equal(await offline.show('chargesHtml'), '');
});

test('a walk-in is listed by the name and email they gave, and an older CRM still says when nobody is known', async () => {
  const walkIn = await boot(() => ({ ok: true, body: { charges: [{ ...CHARGE, memberName: 'Lost <Larry', walkIn: { email: 'larry@example.test' } }] } })).show('chargesHtml');
  assert.match(walkIn, /<strong>Lost &lt;Larry \(walk-in\)<\/strong>/);
  assert.match(walkIn, /Hair Bow · larry@example\.test/);
  assert.match(await boot(() => ({ ok: true, body: { charges: [{ ...CHARGE, memberName: '' }] } })).show('chargesHtml'), /Member not known/);
});

test('"It went through" needs a transaction ID, and says saved only after the server does', async () => {
  let save: any = { ok: false, status: 409, body: { error: { message: 'That transaction is already saved on another payment.' } } };
  const page = boot((_path, options) => (options?.method === 'POST' ? save : { ok: true, body: { charges: [CHARGE] } }));
  await page.show('chargesHtml');
  await page.press('check-open', { 'data-key': CHARGE.key });
  page.field.value = 'abc';
  await page.press('check-charged', { 'data-key': CHARGE.key });
  assert.match(await page.show('chargesHtml'), /It is all numbers/);
  assert.equal(page.calls.filter(call => call.method === 'POST').length, 0);

  page.field.value = '40050000009';
  await page.press('check-charged', { 'data-key': CHARGE.key });
  assert.match(await page.show('chargesHtml'), /already saved on another payment/);
  assert.deepEqual(page.toasts, []);

  save = { ok: true, status: 200, body: { settled: true, charged: true, recorded: true } };
  await page.press('check-charged', { 'data-key': CHARGE.key });
  const posts = page.calls.filter(call => call.method === 'POST');
  assert.equal(posts[1].path, '/v1/billing/charges-to-check/pos-sale-1');
  assert.deepEqual({ ...posts[1].body }, { outcome: 'charged', transactionId: '40050000009' });
  assert.match(page.toasts[0], /^Saved\./);
});

test('"It did not" for a refund sends the number when one was typed', async () => {
  const row = { ...CHARGE, kind: 'refund' };
  const page = boot((_path, options) => (options?.method === 'POST' ? { ok: false, status: 409, body: { error: { message: 'No.' } } } : { ok: true, body: { charges: [row] } }));
  await page.show('chargesHtml');
  await page.press('check-open', { 'data-key': row.key });
  await page.press('check-not-charged', { 'data-key': row.key });
  page.field.value = '40050000009';
  await page.press('check-not-charged', { 'data-key': row.key });
  assert.deepEqual(page.calls.filter(call => call.method === 'POST').map(call => ({ ...call.body })),
    [{ outcome: 'not_charged' }, { outcome: 'not_charged', transactionId: '40050000009' }]);
});

test('a daily billing charge says what it is, and only a login that may settle it can', async () => {
  const html = await boot(() => ({ ok: true, body: { charges: [{ ...CHARGE, kind: 'tuition', reason: 'Authorize.net did not give an answer.', canSettle: false }] } })).show('chargesHtml');
  assert.match(html, /daily billing run/);
  assert.match(html, /did not give an answer/);
  assert.doesNotMatch(html, /data-act="check-open"/);
});

test('the list is read again once it is over a minute old, and typing survives it', async () => {
  let rows = [CHARGE];
  const page = boot(() => ({ ok: true, body: { charges: rows } }));
  await page.show('chargesHtml');
  await page.press('check-open', { 'data-key': CHARGE.key });
  Object.assign(page.field, { value: '4005', key: CHARGE.key });
  rows = [CHARGE, { ...CHARGE, key: 'pos-sale-2', memberName: 'Avery' }];
  assert.doesNotMatch(await page.show('chargesHtml'), /Avery/);
  assert.equal(page.calls.length, 1);
  page.clock.now += 61_000;
  const html = await page.show('chargesHtml');
  assert.match(html, /Avery/);
  assert.match(html, /value="4005"/);
  assert.equal(page.calls.length, 2);
  // What was typed for one charge never lands on another.
  await page.press('check-open', { 'data-key': 'pos-sale-2' });
  assert.match(await page.show('chargesHtml'), /data-key="pos-sale-2" value=""/);
});

test('a login that cannot settle is told who to tell, and gets no form', async () => {
  const html = await boot(() => ({ ok: true, body: { charges: [{ ...CHARGE, canSettle: false }] } })).show('chargesHtml');
  assert.match(html, /Tell the owner or school lead what you find/);
  assert.doesNotMatch(html, /data-act="check-/);
});

test('an old approved charge is added or left out, without asking for its transaction ID again', async () => {
  const old = { ...CHARGE, kind: 'not_saved', transactionId: '40050000001', memberName: '', description: '' };
  const page = boot((_path, options) => (options?.method === 'POST'
    ? { ok: true, body: { settled: true, charged: true, recorded: options.body.outcome === 'add' } } : { ok: true, body: { charges: [old] } }));
  const closed = await page.show('chargesHtml');
  assert.match(closed, /not refunded or voided/);
  assert.match(closed, /Transaction ID 40050000001/);
  await page.press('check-open', { 'data-key': old.key });
  assert.doesNotMatch(await page.show('chargesHtml'), /<input/);
  await page.press('check-add', { 'data-key': old.key });
  await page.show('chargesHtml');
  await page.press('check-open', { 'data-key': old.key });
  await page.press('check-leave-out', { 'data-key': old.key });
  assert.deepEqual(page.calls.filter(call => call.method === 'POST').map(call => call.body.outcome), ['add', 'leave_out']);
  assert.match(page.toasts[0], /now in the payment history/);
  assert.match(page.toasts[1], /^Left out/);
});

test('an unclear refund says so, and a canceled charge needs no second transaction ID', async () => {
  let row: any = { ...CHARGE, kind: 'refund', transactionId: '400500' };
  const page = boot((_path, options) => (options?.method === 'POST'
    ? { ok: true, body: { settled: true, charged: options.body.outcome === 'charged', recorded: options.body.outcome === 'charged' } } : { ok: true, body: { charges: [row] } }));
  const html = await page.show('chargesHtml');
  assert.match(html, /Refund \$21\.10/);
  assert.match(html, /Refund of transaction ID 400500/);
  assert.match(html, /Nobody knows if this money went back/);
  await page.press('check-open', { 'data-key': row.key });
  const form = await page.show('chargesHtml');
  assert.match(form, /Transaction ID of the refund[\s\S]*It went through[\s\S]*It did not/);
  await page.press('check-not-charged', { 'data-key': row.key });
  assert.match(page.toasts[0], /not refunded. It can be refunded again/);
  row = { ...row, kind: 'void' };
  await page.show('chargesHtml');
  await page.press('check-open', { 'data-key': row.key });
  assert.doesNotMatch(await page.show('chargesHtml'), /<input/);
  await page.press('check-charged', { 'data-key': row.key });
  assert.match(page.toasts[1], /refund is now in the payment history/);
});

test('a staff note is escaped and leaves the list only after the server closes it', async () => {
  let ok = false;
  const note = { id: 't1', title: 'A bank payment was returned', body: 'NSF <i>', memberId: 'm-1', memberName: 'Riley', locationId: 'waunakee', createdAt: '2026-12-01T18:00:00Z' };
  const page = boot((_path, options) => (options?.method === 'POST' ? { ok, status: ok ? 200 : 500, body: ok ? { done: true } : null } : { ok: true, body: { tasks: [note] } }));
  assert.match(await page.show('tasksHtml'), /NSF &lt;i>/);
  await page.press('task-done', { 'data-key': 't1' });
  assert.match(await page.show('tasksHtml'), /bank payment was returned/);
  assert.match(page.toasts[0], /not saved/);
  ok = true;
  await page.press('task-done', { 'data-key': 't1' });
  assert.equal(page.calls.at(-1)!.path, '/v1/billing/payment-tasks/t1/done');
  assert.equal(await page.show('tasksHtml'), '');
});

test('a held refund shows its own number, asks for none, and is read again right after a refund', async () => {
  const held = { ...CHARGE, key: 'refund:held-1', kind: 'refund', transactionId: '40050000001', heldId: '40050000077' };
  const page = boot((_path, options) => (options?.method === 'POST' ? { ok: true, status: 200, body: { settled: true, charged: true, recorded: true } } : { ok: true, body: { charges: [held] } }));
  assert.match(await page.show('chargesHtml'), /Refund transaction ID 40050000077.*holding this refund for review, so no money has gone back yet/);
  await page.press('check-open', { 'data-key': held.key });
  assert.doesNotMatch(await page.show('chargesHtml'), /check-charge-id/);
  await page.press('check-charged', { 'data-key': held.key });
  assert.equal(page.calls.filter(call => call.method === 'POST').length, 1);
});

test('an online enrollment payment to check has its two answers, and neither one is sent as a charge', async () => {
  const TASK = { id: 'task-1', locationId: 'waunakee', memberId: null, memberName: '', title: 'Online enrollment paid but not saved', body: 'Press "It was paid: finish enrollment" below.', kind: 'online-enroll-check', createdAt: '2026-12-01T18:00:00Z' };
  const OTHER = { ...TASK, id: 'task-2', title: 'New online enrollment', kind: 'online-enroll-new' };
  let listed = 0;
  const page = boot((path, options) => {
    if (path === '/v1/billing/payment-tasks') { listed += 1; return { ok: true, body: { tasks: listed === 1 ? [TASK, OTHER] : [OTHER] } }; }
    return { ok: true, body: { done: true, enrolled: true, charged: false, message: 'Enrollment is saved with the payment that was already taken. Nothing was charged now.' } };
  });
  const html = await page.show('tasksHtml');
  assert.equal(html.split('data-act="enroll-paid"').length - 1, 1, 'only the note about a payment to check has the buttons');
  assert.match(html, /data-act="enroll-paid" data-key="task-1"[^>]*>It was paid: finish enrollment</);
  assert.match(html, /data-act="enroll-not-paid" data-key="task-1"[^>]*>Not paid, or given back</);
  assert.match(html, /Transaction ID in Authorize\.net, if the note has none<input id="enroll-pay-id-task-1"/);
  page.field.value = ' 60000000123 ';
  await page.press('enroll-paid', { 'data-key': 'task-1' });
  const call = page.calls.at(-1)!;
  assert.equal(JSON.stringify([call.path, call.method, call.body]), JSON.stringify(['/v1/billing/online-enrollments/task-1/finish', 'POST', { outcome: 'paid', transactionId: '60000000123' }]));
  assert.match(page.toasts.at(-1)!, /Nothing was charged now/);
  page.field.value = '';
  await page.press('enroll-not-paid', { 'data-key': 'task-1' });
  assert.equal(JSON.stringify(page.calls.at(-1)!.body), JSON.stringify({ outcome: 'not_paid' }));
  assert.ok(page.calls.every(one => !/charge|pos|refund/.test(one.path)));
});

test('"It did not" for a refund of somebody who is off the event says so, and the notes under it are read again', async () => {
  let names: string[] | undefined = ['Morgan Sample'];
  const page = boot((path, options) => (options?.method === 'POST' ? { ok: true, body: { settled: true, charged: false, recorded: false, ...(names ? { offEvent: names } : {}) } }
    : path.endsWith('payment-tasks') ? { ok: true, body: { tasks: [] } } : { ok: true, body: { charges: [{ ...CHARGE, kind: 'refund' }] } }));
  await page.show('tasksHtml');
  for (const next of [['Ana Alder', 'Ben Birch'], undefined, undefined]) {
    await page.show('chargesHtml');
    await page.press('check-open', { 'data-key': CHARGE.key });
    await page.press('check-not-charged', { 'data-key': CHARGE.key });
    names = next;
  }
  assert.deepEqual(page.toasts, [
    'Marked as not refunded. It can be refunded again. Morgan Sample is off the event already, so Payments to fix has a note to refund them.',
    'Marked as not refunded. It can be refunded again. Ana Alder and Ben Birch are off the event already, so Payments to fix has a note to refund each of them.',
    'Marked as not refunded. It can be refunded again.',
  ]);
  await page.show('tasksHtml');
  assert.equal(page.calls.filter(call => call.path.endsWith('payment-tasks')).length, 2);
});
