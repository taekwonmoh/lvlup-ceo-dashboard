/** The profile's saved cards and the View as family button, run without a browser. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { ANA, full, ok } from './live-desk-fixtures.ts';
import { bootDesk } from './live-desk-harness.ts';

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

test('nothing is called removed until the server says so, and asking never sends a removal', async () => {
  const document = { getElementById: () => null, querySelector: () => null };
  const { CrmWallet } = load('wallet.js', { document });
  const said: string[] = [], asked: string[] = [];
  const state: any = {};
  const ask = { removed: false, code: 'confirm', message: 'Remove it?', warnings: [], choices: [] };
  const replies: any[] = [
    // An older Worker: no such page, then one that already removed the card. Neither opens the question.
    { ok: false, body: { error: { code: 'not_found', message: 'Not found.' } } },
    { ok: true, body: { removed: true } },
    { ok: true, body: ask },
    { ok: false, offline: true },
    { ok: true, body: { disabled: true } },
    { ok: true, body: {} },
    { ok: true, body: { removed: true, next: null } },
  ];
  const ctx = { ui: state, api: async (url: string, options: any = {}) => { asked.push(`${options.method || 'GET'} ${url}`); return replies.shift(); }, render() {}, reload() {}, toast: (_kind: string, text: string) => said.push(text), memberId: 'm', cards: [] };
  for (let i = 0; i < 3; i += 1) {
    assert.equal(state.walletSheet, undefined);
    CrmWallet.click('wallet-remove', { getAttribute: () => 'a' }, ctx);
    await settle();
  }
  assert.equal(state.walletSheet.kind, 'remove');
  assert.equal(said.length, 2);
  assert.doesNotMatch(said.join(' '), /removed/i);
  for (let i = 0; i < 4; i += 1) { CrmWallet.click('wallet-remove-yes', { getAttribute: () => null }, ctx); await settle(); }
  assert.match(said[2], /connection dropped/);
  assert.match(said[3], /Nothing was changed/);
  assert.match(said[4], /check before you try again/);
  assert.equal(said[5], 'Payment method removed.');
  const question = 'GET /v1/payment-methods/a/removal?memberId=m', removal = 'POST /v1/payment-methods/a/remove';
  assert.deepEqual(asked, [question, question, question, removal, removal, removal, removal]);
  assert.doesNotMatch(read('wallet.js'), /'DELETE'/);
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

test('staff add a card with the old number: the typed date goes with it, and Edit opens with the reason if the date was not saved', async () => {
  const sent: any[] = [];
  const old = 'That card was already saved, and it still has its old date, so it cannot be charged. Tap Edit on that card and enter the new date.';
  let answer: object = { method: { ...card({ id: 'pm1', expMonth: 11, expYear: 2026, expired: true }) }, alreadySaved: true, needsDate: 'pm1', message: old };
  const desk = bootDesk('#members', (path, body, method = 'GET') => {
    if (path === '/v1/payment-methods/accept-config') return ok({ clientKeyConfigured: true, clientKey: 'k', apiLoginId: 'l', environment: 'live' });
    if (path === '/v1/payment-methods' && method === 'POST') { sent.push(body); return ok(answer); }
    return full(path);
  });
  desk.context.Accept = { __lvlupEnv: 'live', dispatchData: (_: unknown, reply: (value: unknown) => void) => reply({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'd', dataValue: 'v' } }) };
  const click = async (act: string, attrs = {}) => { desk.click(act, attrs); await desk.settle(); };
  await desk.settle();
  await click('open', { 'data-id': ANA });
  const add = async () => {
    await click('pm-add', { 'data-id': ANA });
    Object.assign(desk.fields, { 'pm-card-pan': '4'.repeat(16), 'pm-card-exp': '05/31', 'pm-card-cvv': '123' });
    await click('pm-sheet-save');
  };
  await add();
  assert.deepEqual([sent[0].expMonth, sent[0].expYear, JSON.stringify(sent).includes('4'.repeat(12))], [5, 2031, false]);
  assert.match(desk.html(), /id="wallet-month"/);
  assert.ok(desk.html().includes(old));
  await click('wallet-close');
  answer = { method: card({ id: 'pm1' }), alreadySaved: true, needsDate: null, message: 'That card was already saved. Its date is now 05/31.' };
  await add();
  assert.doesNotMatch(desk.html(), /id="wallet-month"/);
  assert.match(desk.html(), /That card was already saved\. Its date is now 05\/31\./);
});

test('an expiry typed as 1229, 12/29 or 12 / 2029 goes to the card form as 12/2029, and a wrong one says what to type', async () => {
  const cards: any[] = [];
  const saved: any[] = [];
  const desk = bootDesk('#members', (path, body, method = 'GET') => {
    if (path === '/v1/payment-methods/accept-config') return ok({ clientKeyConfigured: true, clientKey: 'k', apiLoginId: 'l', environment: 'live' });
    if (path === '/v1/payment-methods' && method === 'POST') { saved.push(body); return ok({ method: card({ id: 'pm1' }) }); }
    return full(path);
  });
  desk.context.Accept = { __lvlupEnv: 'live', dispatchData: (sent: any, reply: (value: unknown) => void) => { cards.push(sent.cardData); reply({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'd', dataValue: 'v' } }); } };
  const click = async (act: string, attrs = {}) => { desk.click(act, attrs); await desk.settle(); };
  await desk.settle();
  await click('open', { 'data-id': ANA });
  for (const typed of ['1229', '12/29', '12 / 2029', '122029']) {
    await click('pm-add', { 'data-id': ANA });
    Object.assign(desk.fields, { 'pm-card-pan': '4'.repeat(16), 'pm-card-exp': typed, 'pm-card-cvv': '123' });
    await click('pm-sheet-save');
    assert.equal(cards.at(-1).month + '/' + cards.at(-1).year, '12/2029', typed);
    assert.deepEqual([saved.at(-1).expMonth, saved.at(-1).expYear], [12, 2029], typed);
  }
  for (const typed of ['1329', '12', '0029', '12/2']) {
    await click('pm-add', { 'data-id': ANA });
    Object.assign(desk.fields, { 'pm-card-pan': '4'.repeat(16), 'pm-card-exp': typed, 'pm-card-cvv': '123' });
    await click('pm-sheet-save');
    assert.match(desk.html(), /Enter the expiry as month and year, like 12\/29\./, typed);
  }
  assert.equal(saved.length, 4, 'nothing was sent for a wrong date');
});
