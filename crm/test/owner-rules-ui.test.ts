/** What the staff page leaves out: cash for anyone but an owner, canceling for anyone but a lead, and money at a school without it. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANA, CLASS, EVENT, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const access = Object.fromEntries(['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings'].map(key => [key, true]));
const CARD = '00000000-0000-4000-8000-0000000000d1';
const OWNER = { allSchools: true, role: 'admin', access, canTakeCash: true, canCancelClass: true, moneySchools: null };
const MANAGER = { allSchools: false, role: 'staff', platformRole: 'school_lead', locationIds: ['waunakee', 'verona'], access, canTakeCash: false, canCancelClass: true, moneySchools: null };
const DESK = { ...MANAGER, platformRole: 'front_desk', canCancelClass: false };

async function desk(hash: string, me: Record<string, unknown>, special: (path: string, body: any) => Reply | undefined = () => undefined) {
  const sent: { path: string; body: any }[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET') => {
    if (method !== 'GET' && path !== '/v1/me/prefs') sent.push({ path, body });
    const reply = special(path, body);
    if (reply) return reply;
    if (path === '/v1/staff/me' || path === '/v1/me') return ok({ ...(full(path).body as object), ...me });
    if (path === '/v1/payment-methods') return ok({ methods: [{ id: CARD, label: 'Visa ending 1111', methodType: 'card', isDefault: true, expMonth: 12, expYear: 2099 }] });
    return full(path);
  }, 1280);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, sent, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
/** The ways to pay show once the register knows who pays and what for. */
async function toPay(page: { click: (act: string, attrs?: Record<string, string>) => Promise<void> }) {
  await page.click('pos-member', { 'data-id': ANA });
  await page.click('pos-misc');
}
const CASH = /mp-walkin-open|mp-record|data-act="pos-pay" data-id="(cash|check)"|Record cash|Paid another way/;

test('only an owner sees cash or a check: Today, the plus menu, Billing, a profile, and the register', async () => {
  for (const [who, sees] of [[OWNER, true], [MANAGER, false], [DESK, false]] as const) {
    for (const hash of ['#today', '#billing', '#pos']) {
      const page = await desk(hash, who);
      if (hash === '#today') await page.click('new-menu');
      if (hash === '#pos') await toPay(page);
      assert.equal(CASH.test(page.html()), sees, `${hash} ${(who as any).platformRole || 'owner'}`);
    }
    const page = await desk('#members', who);
    await page.click('open', { 'data-id': ANA });
    assert.equal(/mp-record/.test(page.html()), sees, 'profile');
    assert.match(page.html(), /data-act="profile-charge"/, 'the card stays');
  }
});

test('the register starts on the saved card for everyone else, and says who can take cash', async () => {
  const page = await desk('#pos', DESK);
  await toPay(page);
  assert.match(page.text(), /Only an owner can take cash or a check\./);
  assert.match(page.html(), /class="chip on" data-act="pos-pay" data-id="card"/);
  assert.match(page.html(), /data-act="pos-pay" data-id="preview"/);
  await page.click('pos-pay', { 'data-id': 'cash' });
  assert.match((await page.click('pos-tab', { 'data-tab': 'register' }), page.html()), /class="chip on" data-act="pos-pay" data-id="card"/, 'an old button cannot pick cash');
  await page.click('mp-walkin-open');
  assert.doesNotMatch(page.html(), /mp-record/);
  assert.equal(page.sent.length, 0);
});

test('with no saved card, the register sends staff to an owner, not to No charge', async () => {
  const noCard = (path: string) => (path === '/v1/payment-methods' ? ok({ methods: [] }) : path === '/v1/me/prefs' ? ok({ home_school: 'waunakee' }) : undefined);
  for (const [who, says, never] of [[DESK, /or ask an owner to take cash or a check/, /another way to pay/], [OWNER, /or choose another way to pay/, /ask an owner to take/]] as const) {
    const page = await desk('#pos', who, noCard);
    await toPay(page);
    await page.click('pos-pay', { 'data-id': 'card' });
    assert.match(page.text(), /has no saved payment method at/);
    assert.match(page.text(), says);
    assert.doesNotMatch(page.text(), never);
  }
});

test('only a manager or an owner sees Cancel classes and Cancel this class', async () => {
  for (const [who, sees] of [[OWNER, true], [MANAGER, true], [DESK, false], [{ ...DESK, platformRole: 'coach' }, false]] as const) {
    const page = await desk('#schedule', who);
    assert.equal(/data-act="sched-exceptions"/.test(page.html()), sees, 'the schedule tools');
    assert.match(page.html(), /data-act="sched-new"/, 'the other tools stay');
    await page.click('sched-exceptions');
    assert.equal(/data-act="sched-close-day"|<h2>Cancel classes/.test(page.html()), sees, 'the panel');
    await page.click('open-class', { 'data-id': CLASS });
    if (/sched-session/.test(page.html())) assert.equal(/data-act="sched-cancel-ask"/.test(page.html()), sees, 'one class');
  }
});

test('a school with payments off has no Pro Shop or Billing, and says which school has them', async () => {
  const two = { ...MANAGER, moneySchools: ['waunakee'] };
  const at = (school: string) => (path: string) => (path === '/v1/me/prefs' ? ok({ home_school: school }) : undefined);
  for (const hash of ['#billing', '#pos']) {
    const away = await desk(hash, two, at('verona'));
    assert.match(away.text(), /Payments at .*Verona are not on your login\. Pick .*Waunakee at the top\./, hash);
    const home = await desk(hash, two, at('waunakee'));
    assert.doesNotMatch(home.text(), /are not on your login/, hash);
  }
  const all = await desk('#billing', two, at('all'));
  assert.match(all.text(), /Payments here are for .*Waunakee only\./);
  const asked = all.paths().filter(path => path.includes('/v1/financials/summary'));
  assert.ok(asked.every(path => !path.includes('verona')), asked.join(' '));
});
