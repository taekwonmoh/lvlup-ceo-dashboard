/** The profile's saved cards and the View as family button, run without a browser. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const ui = join(dirname(fileURLToPath(import.meta.url)), '../ui');
const read = (file: string) => readFileSync(join(ui, file), 'utf8');
const esc = (value: unknown) => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function load(file: string, window: Record<string, any>) {
  runInNewContext(read(file), { window, document: window.document });
  return window;
}
const card = (extra: object) => ({ id: 'a', label: 'Visa ending 1111', expMonth: 8, expYear: 2028, isDefault: false, expired: false, shared: false, otherFamilies: 0, editable: true, ...extra });

test('the list labels shared and expired cards, offers only what works, and escapes names', () => {
  const { CrmWallet } = load('wallet.js', {});
  const one = (extra: object) => CrmWallet.listHtml(esc, [card(extra)], false);
  assert.match(one({ shared: true, editable: false }), /Shared from another family/);
  assert.doesNotMatch(one({ shared: true, editable: false }), /wallet-edit/);
  assert.match(one({ otherFamilies: 2 }), /Shared with another family/);
  assert.doesNotMatch(one({ expired: true }), /wallet-default/);
  assert.doesNotMatch(one({ isDefault: true }), /wallet-default/);
  assert.doesNotMatch(one({ label: '<img onerror=x>' }), /<img/);
  assert.match(CrmWallet.listHtml(esc, [card({ isDefault: true }), card({ id: 'b', isDefault: true })], false), /More than one method is marked Default/);
  const sheet = { walletSheet: { kind: 'remove', memberId: 'm', ask: { message: '<b>', warnings: ['<i>'], choices: [] } } };
  assert.doesNotMatch(CrmWallet.sheetHtml(esc, sheet, 'm'), /<b>|<i>/);
  assert.equal(CrmWallet.sheetHtml(esc, sheet, 'someone-else'), '');
});

test('nothing is called removed until the server says so', async () => {
  const document = { getElementById: () => null, querySelector: () => null };
  const { CrmWallet } = load('wallet.js', { document });
  const said: string[] = [], asked: string[] = [];
  const state: any = {};
  const replies: any[] = [
    { ok: true, body: { removed: false, code: 'confirm', message: 'Remove it?', warnings: [], choices: [] } },
    { ok: false, offline: true },
    { ok: true, body: { disabled: true } },
    { ok: true, body: { removed: true, next: null } },
  ];
  const ctx = { ui: state, api: async (url: string) => { asked.push(url); return replies.shift(); }, render() {}, reload() {}, toast: (_kind: string, text: string) => said.push(text), memberId: 'm', cards: [] };
  CrmWallet.click('wallet-remove', { getAttribute: () => 'a' }, ctx);
  await settle();
  assert.equal(state.walletSheet.kind, 'remove');
  assert.deepEqual(said, []);
  for (let i = 0; i < 3; i += 1) { CrmWallet.click('wallet-remove-yes', { getAttribute: () => null }, ctx); await settle(); }
  assert.match(said[0], /connection dropped/);
  assert.match(said[1], /Nothing was changed/);
  assert.equal(said[2], 'Payment method removed.');
  assert.deepEqual(asked.map(url => url.includes('confirm=1')), [false, true, true, true]);
});

test('fixing the address on an expired card leaves its old date out of the request', async () => {
  const fields: Record<string, { value: string }> = { 'wallet-month': { value: '02' }, 'wallet-year': { value: '2024' }, 'wallet-zip': { value: '53597' } };
  const document = { getElementById: (id: string) => fields[id] || null, querySelector: () => null };
  const { CrmWallet } = load('wallet.js', { document });
  const old = card({ expMonth: 2, expYear: 2024, expired: true });
  const state = { walletSheet: { kind: 'edit', memberId: 'm', card: old } };
  assert.match(CrmWallet.sheetHtml(esc, state, 'm'), /<option value="2024" selected>/);
  let sent: any;
  CrmWallet.click('wallet-edit-save', { getAttribute: () => null }, {
    ui: state, api: async (_url: string, options: any) => { sent = options.body; return { ok: true, body: { updated: true } }; },
    render() {}, reload() {}, toast() {}, memberId: 'm', cards: [old],
  });
  await settle();
  assert.equal(JSON.stringify(sent), JSON.stringify({ memberId: 'm', billing: { zip: '53597' } }));
});

test('View as family opens the tab on the tap, and only ever sends it to the members site', async () => {
  for (const [reply, goes, closed] of [
    [{ ok: true, body: { url: 'https://lvlupma.com/members#viewas=va_x', viewing: 'Pat', canSignIn: true } }, 'https://lvlupma.com/members#viewas=va_x', false],
    [{ ok: true, body: { url: 'https://elsewhere.example.test/' } }, '', true],
    [{ ok: false, body: { error: { message: 'Not found.' } } }, '', true],
  ] as const) {
    let went = '', shut = false, openedFirst = false, asked = false;
    const tab = { opener: {}, document: { body: {} }, location: { replace: (url: string) => { went = url; } }, close: () => { shut = true; } };
    const { CrmViewAs } = load('view-as.js', { open: () => { openedFirst = !asked; return tab; } });
    CrmViewAs.open('m', { api: async () => { asked = true; return reply; }, toast() {} });
    await settle();
    assert.deepEqual([went, shut, openedFirst, tab.opener], [goes, closed, true, null]);
  }
});

test('the button is in the member list and the profile, not on leads or other lists', () => {
  const staff = read('staff.js'), ops = read('studio-ops.js');
  assert.match(staff, /studio\.line\(studioCtx\(\), row, 'open', meta, view === 'members' \? viewAsButton\(row\) : ''\)/);
  assert.match(staff, /return liveDesk\(\) && window\.CrmViewAs/);
  assert.equal(ops.match(/return line\(ctx, person, 'open', esc\([^\n]*\)\) \+/g)?.length, 2, 'the other lists pass no button');
  const html = readFileSync(join(ui, '../index.html'), 'utf8');
  for (const file of ['wallet.js', 'view-as.js', 'wallet.css']) assert.ok(html.includes(`./ui/${file}?v=`));
});
