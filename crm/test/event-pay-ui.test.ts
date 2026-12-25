/** The pay page on a public event link, run against a stand-in page and a stand-in CRM. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '../ui/event-pay.js'), 'utf8');
const API = 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
const PAN = '4111' + '1111' + '1111' + '1111';
const QUOTE = { subtotalCents: 6500, discountCents: 0, feeCents: 195, totalCents: 6695, tierName: null, promoError: null };
const PAID = { status: 'paid', charged: true, receipt: { eventName: 'Camp', people: [{ name: 'Casey Sample', amountCents: 6500 }], ...QUOTE, methodLabel: 'Visa ending 1111', invoiceNumber: 'evt1', paidOn: '2026-12-24' } };
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

function page(reply: (path: string, body: any) => { status: number; body: any } | null, memory: Record<string, string> = {}) {
  const typed: Record<string, string> = { 'ep-child': 'Casey Sample', 'ep-name': 'Kim Sample', 'ep-email': 'kim@example.test', 'ep-pan': PAN, 'ep-exp': '12/30', 'ep-cvv': '123', 'ep-zip': '53597' };
  const nodes: Record<string, any> = {};
  const calls: { path: string; body: any }[] = [];
  const app: any = { innerHTML: '' };
  const world: any = {
    crypto: globalThis.crypto, setTimeout: (fn: () => void, ms: number) => (ms < 1000 ? setTimeout(fn, 0) : 0),
    CrmAcceptReady: { dispatchData: (_: unknown, done: (out: unknown) => void) => done({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'token' } }) },
    sessionStorage: { getItem: (k: string) => memory[k] ?? null, setItem: (k: string, v: string) => { memory[k] = v; }, removeItem: (k: string) => { delete memory[k]; } },
    document: { getElementById: (id: string) => (nodes[id] ??= { get value() { return typed[id] || ''; }, focus() {}, scrollIntoView() {}, innerHTML: '', textContent: '' }) },
    fetch: async (url: string, options?: { body?: string }) => {
      const path = url.replace(`${API}/v1/public/events/camp`, '');
      const body = options?.body ? JSON.parse(options.body) : null;
      calls.push({ path, body });
      const out = path === '/pay-config' ? { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } } : path === '/pay-quote' ? { status: 200, body: { quote: QUOTE, full: false } } : reply(path, body);
      if (!out) throw new TypeError('connection lost');
      return { status: out.status, json: async () => out.body };
    },
  };
  world.globalThis = world;
  vm.runInNewContext(source, world);
  const open = (api = API) => world.CrmEventPay.open({
    app, api, model: { slug: 'camp', title: 'Camp <b>', locationId: 'waunakee', tiers: [] }, when: 'Mar 22', school: 'LVLUP Waunakee',
    fieldsHtml: () => '', readFields() {}, missingField: () => '', answers: () => ({}), calendar() {}, back() {}, waitlist() {},
  });
  const press = async (act: string) => { app.onclick({ target: { closest: () => ({ disabled: false, getAttribute: () => act }) } }); await settle(); };
  const pays = () => calls.filter(call => call.path === '/pay').map(call => call.body);
  return { app, calls, memory, nodes, open, pays, press };
}

test('a guest pays once, the card number never leaves the page, and only the server says paid', async () => {
  const p = page(() => ({ status: 200, body: PAID }));
  p.open();
  await settle();
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $66.95');
  assert.doesNotMatch(p.app.innerHTML, /Camp <b>/);
  void p.press('pay');
  await p.press('pay');
  assert.equal(p.pays().length, 1);
  assert.match(p.pays()[0].key, /^[a-f0-9]{36}$/);
  assert.deepEqual([p.pays()[0].expectedTotalCents, p.pays()[0].opaqueData.dataValue], [6695, 'token']);
  assert.doesNotMatch(JSON.stringify(p.calls), new RegExp(PAN));
  assert.match(p.app.innerHTML, /Total paid/);
});

test('a decline is told in the server words and the next press is a new payment', async () => {
  const p = page(() => ({ status: 402, body: { status: 'declined', error: { message: 'The bank said no.' } } }));
  p.open();
  await settle();
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /The bank said no/);
  await p.press('pay');
  assert.equal(new Set(p.pays().map(body => body.key)).size, 2);
  assert.doesNotMatch(p.app.innerHTML, /signed up/);
});

test('a lost answer keeps its key: asked about first, sent again with the same one, and remembered after a reload', async () => {
  let known = false;
  const p = page(path => path === '/pay' ? null : known ? { status: 200, body: PAID } : { status: 404, body: { error: {} } });
  p.open();
  await settle();
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /will not be charged twice/);
  await p.press('pay');
  assert.equal(new Set(p.pays().map(body => body.key)).size, 1);
  known = true;
  const later = page(() => ({ status: 200, body: PAID }), p.memory);
  later.open();
  await settle();
  assert.equal(later.calls[0].path, `/orders/${p.pays()[0].key}`);
  assert.match(later.app.innerHTML, /Total paid/);
});

test('a changed price is shown and not charged until the parent presses Pay again', async () => {
  let total = 7210;
  const p = page(() => ({ status: 409, body: { error: { code: 'total_changed', message: 'The price changed.' }, quote: { ...QUOTE, totalCents: total } } }));
  p.open();
  await settle();
  await p.press('pay');
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $72.10');
  assert.equal(p.pays().length, 1);
});

test('card details are only taken when the page talks to the CRM itself', () => {
  const p = page(() => null);
  assert.equal(p.open('https://evil.example'), false);
  assert.equal(p.open('https://someone-else.workers.dev'), false);
  assert.match(readFileSync(join(here, '../preview/event.html'), 'utf8'), /event-pay\.js[\s\S]*event-page\.js/);
});
