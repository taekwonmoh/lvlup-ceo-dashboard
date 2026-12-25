/** The two payment panels: charges to check, and register receipts by email. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(fileURLToPath(new URL('../ui/payment-checks.js', import.meta.url)), 'utf8');
const CHARGE = {
  key: 'pos-sale-1', chargedAt: '2026-12-01T18:00:00Z', locationId: 'waunakee', memberName: '<b>Riley</b>', amountCents: 2110,
  description: 'Hair Bow', methodLabel: 'Visa ending 1111', invoiceNumber: 'pos123', canSettle: true,
};

function boot(answer: (path: string, options?: any) => any, live = true) {
  const root: any = { CrmUi: { school: (id: string) => ({ name: id === 'waunakee' ? 'Waunakee' : '' }) } };
  const field = { value: '' };
  const toasts: string[] = [];
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  vm.runInNewContext(source, { globalThis: root, document: { getElementById: () => field }, Date, encodeURIComponent });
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
  const show = async (panel: 'chargesHtml' | 'receiptsHtml') => {
    root.CrmPaymentChecks[panel](ctx);
    await new Promise(resolve => setImmediate(resolve));
    return String(root.CrmPaymentChecks[panel](ctx));
  };
  return { show, press, calls, toasts, field };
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

test('"It was charged" needs a transaction ID, and says saved only after the server does', async () => {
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

test('a daily billing charge can be seen here but not settled', async () => {
  const html = await boot(() => ({ ok: true, body: { charges: [{ ...CHARGE, canSettle: false }] } })).show('chargesHtml');
  assert.match(html, /daily billing run/);
  assert.doesNotMatch(html, /data-act="check-open"/);
});

test('a receipt switch changes only after the server saves it, and says when email is off for everyone', async () => {
  let ok = false;
  const answer = (_path: string, options?: any) => (options?.method === 'PUT' && !ok
    ? { ok: false, status: 500, body: null }
    : { ok: true, body: { emailOn: false, schools: [{ locationId: 'waunakee', emailReceipts: options?.method === 'PUT' }] } });
  const page = boot(answer);
  const before = await page.show('receiptsHtml');
  assert.match(before, /aria-pressed="false"[^>]*>Off</);
  assert.match(before, /nothing is sent yet/);
  await page.press('receipt-toggle', { 'data-id': 'waunakee' });
  assert.match(await page.show('receiptsHtml'), />Off</);
  assert.match(page.toasts[0], /not saved/);
  ok = true;
  await page.press('receipt-toggle', { 'data-id': 'waunakee' });
  assert.match(await page.show('receiptsHtml'), />On</);
  const shown = await boot(() => ({ ok: true, body: { emailOn: true, schools: [{ locationId: 'waunakee', emailReceipts: true }] } })).show('receiptsHtml');
  assert.doesNotMatch(shown, /nothing is sent yet/);
});
