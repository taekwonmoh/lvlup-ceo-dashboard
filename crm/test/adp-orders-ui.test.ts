/**
 * The Free ADP and Tiger Leaders items card on Pro Shop, Orders, against a made-up CRM that answers the way
 * crm/src/adp-order-routes.ts does. The card may only show what the server said, and only send what
 * was picked and typed. Invented people only. Nothing here reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type Row = Record<string, any>;
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const SOURCE = read('../ui/adp-orders.js');
const CSS = read('../ui/adp-orders.css');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FORM = uid(1);
const OTHER = uid(2);
const RILEY = uid(901);
const DRAGON = uid(11);

const MAY_NONE = { match: false, details: false, approve: false, fee: false, hold: false, holdOff: false, order: false, decline: false, reopen: false, takeBack: false };
function item(name: 'uniform' | 'weapon', over: Row = {}): Row {
  return {
    item: name, state: 'waiting', label: name === 'uniform' ? 'Custom uniform' : 'Dragon combat weapon, Youth', valueCents: name === 'uniform' ? 19900 : 4500, problem: null, note: '',
    closedBy: null, closedOn: null, saleKey: null, line: null, freeOnShelf: null, mayHandOver: false, ...over,
  };
}
function form(over: Row = {}): Row {
  const { may, items, ...rest } = over;
  return {
    id: FORM, program: 'adp', receivedOn: '2027-01-12', formSchoolId: 'waunakee', schoolId: 'waunakee', applicantName: 'Riley Sample', email: 'parent@example.test',
    student: { id: RILEY, name: 'Riley Sample' }, matchedBy: 'auto', suggestions: [], uniformSize: '3', nameOnUniform: 'SAMPLE', weaponSize: 'youth', weaponSizeFrom: 'birth_date', adidas: false,
    approved: null, hold: null, fee: 'unknown', feeNote: '', twoForms: null, sentTwice: false, secondFormOn: null, leftProgram: false,
    headline: 'Waiting for a school lead to approve.', blockers: ['approval', 'fee'], checkSize: false,
    items: items || [item('uniform'), item('weapon')], may: { ...MAY_NONE, ...(may || {}) }, ...rest,
  };
}
const placed = (name: 'uniform' | 'weapon', status = 'needs_ordering', over: Row = {}) => item(name, {
  state: 'placed', saleKey: `adp:${FORM}:${name}`, line: { id: uid(name === 'uniform' ? 71 : 72), status }, mayHandOver: name === 'weapon' && !['picked_up', 'canceled'].includes(status), ...over,
});
const SETTINGS = () => ({
  autoPlace: true, staleAfterDays: 60, adidasExtraCents: 5000, uniformSizes: ['000', '00', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'], uniformSizesExtra: ['000', '00', '9'],
  weaponYouth: { itemId: DRAGON, variant: 'Youth', name: 'Combat Weapon Dragon', ready: true }, weaponAdult: { itemId: DRAGON, variant: 'Adult', name: 'Combat Weapon Dragon', ready: true },
});

type Call = { method: string; path: string; body?: any };
type Over = {
  on?: boolean; live?: boolean; boss?: boolean; school?: string; forms?: Row[]; done?: Row[]; more?: boolean;
  answer?: (call: Call) => unknown; cart?: boolean; desk?: boolean; people?: Row[]; side?: string;
};

function boot(over: Over = {}) {
  const fields: Record<string, any> = {};
  const context: Record<string, any> = { console, Intl, Date, Promise, JSON, atob, document: { getElementById: (id: string) => fields[id] || null } };
  const seen = { cart: 0, admin: 0, desk: [] as string[] };
  if (over.cart !== false) {
    context.CrmShopDiscountCart = { changed() { seen.cart += 1; } };
    context.CrmShopDiscountAdmin = { changed() { seen.admin += 1; } };
  }
  // The side of the CRM that is on the screen, as ui/side.js says it.
  if (over.side) context.CrmSide = { now: () => over.side };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'adp-orders.js' });
  const page = context.CrmAdpOrders;
  const calls: Call[] = [];
  const state = { school: over.school ?? 'waunakee', token: 'h.' + Buffer.from(JSON.stringify({ email: 'desk@example.test' })).toString('base64url') + '.s', renders: 0, on: over.on !== false };
  const crm = { forms: over.forms || [form()], done: over.done || [] as Row[] };
  const ok = (body: Row) => ({ ok: true, status: 200, body });
  const no = (status: number, code: string, message: string) => ({ ok: false, status, body: { error: { code, message } } });

  function answer(call: Call): unknown {
    const url = new URL('http://crm.test' + call.path);
    if (!state.on) return call.method === 'GET' ? ok({ on: false }) : { ok: false, status: 409, body: { on: false, error: { code: 'off', message: 'Free ADP items are off. Nothing was changed.' } } };
    if (url.pathname === '/v1/pro-shop/adp-orders' && call.method === 'GET') {
      const show = url.searchParams.get('show') === 'done' ? crm.done : crm.forms;
      return ok({ on: true, may: { settings: over.boss === true, noSchool: over.boss === true },
        settings: { ...SETTINGS(), ...(over.boss ? { weaponChoices: [{ itemId: DRAGON, variant: 'Youth', label: 'Combat Weapon Dragon, Youth' }, { itemId: DRAGON, variant: 'Adult', label: 'Combat Weapon Dragon, Adult' }] } : {}) },
        applications: show, more: over.more === true });
    }
    return no(404, 'not_found', 'Not found.');
  }
  const ctx: Row = {
    live: over.live !== false,
    api: async (path: string, opts: Row = {}) => {
      // The page lives in its own world. What it sent is copied into this one, as the network would.
      const call: Call = { method: opts.method || 'GET', path, ...(opts.body === undefined ? {} : { body: JSON.parse(JSON.stringify(opts.body)) }) };
      calls.push(call);
      const mine = over.answer ? over.answer(call) : undefined;
      return mine === undefined ? answer(call) : mine;
    },
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    schoolId: () => state.school,
    school: (id: string) => ({ waunakee: { name: 'Waunakee' }, verona: { name: 'Verona' }, eastmad: { name: 'East Madison' } } as Row)[id] || null,
    token: () => state.token,
    render: () => { state.renders += 1; },
    toast: () => {},
    findPeople: (q: string) => ({ rows: (over.people || [{ id: RILEY, first: 'Riley', last: 'Sample', school: 'waunakee' }, { id: uid(902), first: 'Rio <b>', last: 'Other', school: 'waunakee' }])
      .filter(one => `${one.first} ${one.last}`.toLowerCase().includes(q)), state: 'ready', more: false }),
  };
  if (over.desk !== false) context.CrmPosDesk = { handle(act: string, el: unknown, got: unknown) { seen.desk.push(act); assert.equal(el, null); assert.equal(got, ctx); ctx.render(); return true; } };
  const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const el = (attrs: Row = {}) => ({ getAttribute: (name: string) => (name in attrs ? String(attrs[name]) : null) });
  const draw = async () => { page.card(ctx); await settle(); return page.card(ctx) as string; };
  /** A tap, then the page as it is drawn again: a box that is no longer on the page is gone, with what was typed in it. */
  const tap = async (act: string, attrs: Row = {}) => {
    const took = page.handle(act, el({ 'data-id': FORM, ...attrs }), ctx);
    await settle();
    const html = String(page.card(ctx));
    for (const id of Object.keys(fields)) if (!html.includes(`id="${id}"`)) delete fields[id];
    return took;
  };
  const type = (id: string, value: unknown) => { fields[id] = typeof value === 'boolean' ? { id, checked: value, value: '' } : { id, value }; return page.onInput(fields[id]); };
  const writes = () => calls.filter(call => call.method !== 'GET');
  /** Where the cursor was put, in order. A box or block is on the page here once it is named. */
  const focused: string[] = [];
  const onPage = (...ids: string[]) => { for (const id of ids) fields[id] = { id, value: '', checked: false, focus() { focused.push(id); }, scrollIntoView() {} }; };
  return { page, ctx, calls, state, crm, seen, fields, draw, tap, type, writes, settle, ok, no, focused, onPage };
}

/** Text a person reads: the tags are gone. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const acts = (html: string) => [...html.matchAll(/data-act="([^"]+)"/g)].map(m => m[1]);
const buttons = (html: string) => [...html.matchAll(/<button[^>]*data-act="pos-adp-[^"]*"[^>]*>([^<]*)<\/button>/g)].map(m => m[1]);

test('the card is an empty string in sample mode, before the first answer, when off, and without the hook', async () => {
  // Sample mode: nothing is asked and nothing is drawn.
  const sample = boot({ live: false });
  assert.equal(await sample.draw(), '');
  assert.equal(sample.calls.length, 0);
  // Before the first answer.
  const first = boot();
  assert.equal(first.page.card(first.ctx), '');
  assert.equal(first.calls.length, 1);
  await first.settle();
  assert.match(first.page.card(first.ctx), /Free ADP and Tiger Leaders items/);
  assert.equal(first.calls.length, 1, 'asked once per login and school');
  // Off, a server from before this card, and an answer that is not the card's.
  const off = boot({ on: false });
  assert.equal(await off.draw(), '');
  for (const answer of [{ ok: false, status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } }, { ok: false, status: 403, body: { error: {} } }, { ok: false, status: 500, body: null }, { ok: true, status: 200, body: {} }, null]) {
    const odd = boot({ answer: () => answer });
    assert.equal(await odd.draw(), '', JSON.stringify(answer));
  }
  // A press while off draws nothing and sends nothing.
  assert.equal(await off.tap('pos-adp-order'), true);
  assert.equal(off.writes().length, 0);
  // The switch goes off while the card is open: the press is refused and the card is gone.
  const going = boot({ forms: [form({ may: { order: true }, headline: 'Ready. Tap Order now.', blockers: [] })] });
  assert.match(await going.draw(), /Order now/);
  going.state.on = false;
  await going.tap('pos-adp-order');
  assert.equal(going.page.card(going.ctx), '');
  // Without the hook the Orders page draws nothing in its place, and sends it no tap.
  const desk = read('../ui/pos-desk.js');
  assert.match(desk, /\(root\.CrmAdpOrders \? root\.CrmAdpOrders\.card\(ctx\) : ''\)/);
  assert.match(desk, /root\.CrmAdpOrders \? root\.CrmAdpOrders\.handle\(act, el, ctx\) : false/);
  // An act that is not this card's is not taken.
  assert.equal(first.page.handle('pos-desk-retry', null, first.ctx), false);
  assert.equal(first.page.onInput({ id: 'pos-desk-note', value: 'x' }), false);
});

test('every headline is drawn as the server said it, with the title, the lede and the tabs', async () => {
  const headlines = [
    'Pick the student.', 'Two forms with different answers. Pick one.', 'On hold. Mom wants to check the size. A school lead can take it off.', 'Uniform size needed.', 'Size 12 is not on the list. Pick a size.',
    'Name for the back needed.', 'Weapon size needed. Pick Youth or Adult.', 'The Dragon combat weapon is not set up yet. An owner picks it in Settings.', 'This form is from January 12. Check the size.',
    'Adidas uniform. Sell it at the register. The free part comes off there and the family pays the difference.',
    'The free uniform is not set up for this order. Ask an owner to check Discounts and free items.', 'The free weapon is not set up for this order. Ask an owner to check Discounts and free items.',
    'The uniform would not be fully free at today\'s prices. Nothing was ordered. Ask an owner to check Discounts and free items.', 'Waiting for a school lead to approve.',
    'Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.', 'Waiting for the upgrade fee.', 'No upgrade fee on record here. A school lead taps The fee is paid.',
    'Ready. It goes on Orders tomorrow morning, or tap Order now.', 'Ready. Tap Order now.',
  ];
  for (const headline of headlines) {
    const ready = headline.startsWith('Ready.');
    const app = boot({ forms: [form({ headline, blockers: ready ? [] : ['x'] })] });
    const html = await app.draw();
    assert.ok(text(html).includes(headline), headline);
    assert.match(html, ready ? /class="adp-headline ok"/ : /class="adp-headline"/, headline);
  }
  const app = boot({ forms: [form({ program: 'tiger-leaders' }), form({ id: OTHER, student: null, applicantName: 'Avery <b>Other', email: 'a<b>@example.test', headline: 'Pick the student.' })] });
  const html = await app.draw();
  const seen = text(html);
  for (const words of ['Free ADP and Tiger Leaders items', 'Forms from the website. Each student gets one uniform and one Dragon combat weapon.', 'Open', 'Done', 'Tiger Leaders', 'ADP', 'Custom uniform', 'Dragon combat weapon, Youth',
    'Waiting.', 'Value $199.00. Free with ADP.', 'Value $45.00. Free with ADP.', 'Value $199.00. Free with Tiger Leaders.', 'Value $45.00. Free with Tiger Leaders.',
    'Middleweight uniform. An Adidas uniform is $50.00 more.', 'Youth, from the birth date on file.']) assert.ok(seen.includes(words), words);
  // What a family typed is never markup.
  assert.ok(!html.includes('<b>Other') && html.includes('Avery &lt;b&gt;Other') && html.includes('a&lt;b&gt;@example.test'));
  assert.match(html, /<section class="card adp" aria-label="Free ADP and Tiger Leaders items">/);
  // Nothing waits.
  const empty = boot({ forms: [] });
  assert.ok(text(await empty.draw()).includes('No forms are waiting.'));
  // The Done tab asks for the other list and keeps the card on the page while it loads.
  const done = boot({ forms: [], done: [form({ headline: '', blockers: [], items: [placed('uniform', 'picked_up'), placed('weapon', 'picked_up')] })] });
  await done.draw();
  assert.equal(done.page.handle('pos-adp-show', { getAttribute: (name: string) => (name === 'data-value' ? 'done' : null) }, done.ctx), true);
  const loading = done.page.card(done.ctx);
  assert.ok(text(loading).includes('Free ADP and Tiger Leaders items') && text(loading).includes('Loading'));
  await done.settle();
  const shown = text(done.page.card(done.ctx));
  assert.ok(shown.includes('On Orders. Picked up.') && done.calls.some(call => /show=done/.test(call.path)));
});

test('each item line, each fact and each school group says what the server said', async () => {
  const lines: Array<[Row, string[]]> = [
    [{ items: [placed('uniform', 'needs_ordering'), placed('weapon', 'ordered')] }, ['On Orders. Needs ordering.', 'On Orders. Ordered.']],
    [{ items: [placed('uniform', 'received'), placed('weapon', 'ready_for_pickup', { freeOnShelf: 2 })] }, ['On Orders. Received.', 'On Orders. Ready for pickup.', '2 on the shelf at Waunakee.']],
    [{ items: [placed('uniform', 'picked_up'), placed('weapon', 'needs_ordering', { freeOnShelf: 0 })] }, ['On Orders. Picked up.', 'None on the shelf. Order it on Orders.']],
    [{ items: [placed('uniform'), placed('weapon', 'canceled')] }, ['Canceled on Orders. This still counts as the student\'s free item. Move the order back to Needs ordering, or ask someone who is allowed to take free items back.']],
    // A form with no student that this school sees because the family has a student here, and one the student's school sees too.
    [{ student: null, familySchool: 'here', formSchoolId: 'verona', schoolId: 'verona' }, ['This form came for Verona. The family has a student at your school.']],
    [{ student: null, familySchool: 'here', formSchoolId: null, schoolId: null }, ['The family has a student at your school.']],
    [{ student: null, familySchool: 'elsewhere' }, ['No student at your school fits this family. The student\'s school sees this form too.']],
    [{ items: [item('uniform', { state: 'had_before', note: 'This student is marked as already given the ADP free custom uniform.' }), item('weapon', { state: 'had_before', note: 'This student already had the ADP free combat weapon on June 3.' })] },
      ['This student is marked as already given the ADP free custom uniform.', 'This student already had the ADP free combat weapon on June 3.']],
    [{ items: [item('uniform', { state: 'declined', note: 'Family changed its mind', closedBy: 'lead@example.test', closedOn: '2027-01-14' }), placed('weapon')] }, ['Declined by lead@example.test on January 14, 2027. Family changed its mind']],
    [{ items: [placed('uniform'), item('weapon', { state: 'taken_back', closedOn: '2027-01-15' })] }, ['Taken back on January 15, 2027.']],
    [{ weaponSize: 'adult', weaponSizeFrom: 'form', items: [item('uniform'), item('weapon', { label: 'Dragon combat weapon, Adult' })] }, ['Adult, from the form.', 'Dragon combat weapon, Adult']],
    [{ weaponSizeFrom: 'staff' }, ['Youth, picked by staff.']],
    [{ formSchoolId: 'verona' }, ['Form said Verona.']],
    [{ sentTwice: true }, ['Sent twice.']],
    [{ secondFormOn: '2027-02-01' }, ['A second form came on February 1, 2027. Nothing new was ordered.']],
    [{ leftProgram: true, items: [placed('uniform'), placed('weapon')] }, ['Not on ADP or Tiger Leaders now. Decide what to do with the open items.']],
  ];
  for (const [over, wanted] of lines) {
    const app = boot({ forms: [form(over)] });
    const seen = text(await app.draw());
    for (const words of wanted) assert.ok(seen.includes(words), `${words}\n--- in ---\n${seen}`);
  }
  // A weapon nobody counts has no shelf line and can still be handed over. With none free the button is not offered.
  const uncounted = await boot({ forms: [form({ items: [placed('uniform'), placed('weapon')] })] }).draw();
  assert.ok(!text(uncounted).includes('on the shelf') && buttons(uncounted).includes('Hand over from the shelf'));
  const none = await boot({ forms: [form({ items: [placed('uniform'), placed('weapon', 'needs_ordering', { freeOnShelf: 0 })] })] }).draw();
  assert.ok(!buttons(none).includes('Hand over from the shelf'));
  // Every school on the page: one group per school, and a form with no school in its own group.
  const all = boot({ school: 'all', boss: true, forms: [form(), form({ id: OTHER, schoolId: 'verona', formSchoolId: 'verona' }), form({ id: uid(3), schoolId: null, formSchoolId: null, student: null, headline: 'Pick the student.' })] });
  const html = await all.draw();
  assert.deepEqual([...html.matchAll(/<h4>([^<]*)<\/h4>/g)].map(m => m[1]), ['Waunakee', 'Verona', 'No school given']);
  assert.match(all.calls[0].path, /school=all/);
  const capped = boot({ more: true });
  assert.ok(text(await capped.draw()).includes('Only the newest 100 forms are shown.'));
});

test('a button is there only when the server said this login may press it', async () => {
  const names: Array<[string, string, Row]> = [
    ['match', 'Pick another student', {}], ['match', 'Pick student', { student: null }], ['details', 'Fix details', {}], ['approve', 'Approve', {}], ['fee', 'The fee is paid', {}], ['hold', 'Put on hold', {}], ['holdOff', 'Take off hold', {}],
    ['order', 'Order now', {}], ['decline', 'Decline', {}], ['reopen', 'Open again', {}],
  ];
  assert.deepEqual(buttons(await boot().draw()).filter(label => label !== 'Open' && label !== 'Done'), []);
  for (const [may, label, over] of names) {
    const html = await boot({ forms: [form({ ...over, may: { [may]: true } })] }).draw();
    assert.deepEqual(buttons(html).filter(one => one !== 'Open' && one !== 'Done'), [label], may);
  }
  // Approve becomes Take approval back once it is approved. Size is right shows only for an old form.
  assert.ok(buttons(await boot({ forms: [form({ approved: { by: 'lead@example.test', on: '2027-01-13' }, may: { approve: true } })] }).draw()).includes('Take approval back'));
  assert.ok(buttons(await boot({ forms: [form({ checkSize: true, may: { details: true } })] }).draw()).includes('Size is right'));
  assert.ok(!buttons(await boot({ forms: [form({ checkSize: true })] }).draw()).includes('Size is right'));
  // Take back: only a login on the short list, and only on a placed item.
  const both = [placed('uniform'), placed('weapon')];
  assert.ok(!buttons(await boot({ forms: [form({ items: both })] }).draw()).includes('Take back'));
  assert.equal(buttons(await boot({ forms: [form({ items: both, may: { takeBack: true } })] }).draw()).filter(one => one === 'Take back').length, 2);
  assert.ok(!buttons(await boot({ forms: [form({ may: { takeBack: true } })] }).draw()).includes('Take back'));
  // The two forms: the buttons need the details right.
  const two = { twoForms: { receivedOn: '2027-01-20', uniformSize: '4', nameOnUniform: 'RILEY', weaponSize: 'adult' }, headline: 'Two forms with different answers. Pick one.' };
  assert.ok(!buttons(await boot({ forms: [form(two)] }).draw()).includes('Use the newer one'));
  const picked = await boot({ forms: [form({ ...two, may: { details: true } })] }).draw();
  assert.ok(buttons(picked).includes('Use the first') && buttons(picked).includes('Use the newer one'));
  assert.ok(text(picked).includes('Newer form, January 20, 2027. Size 4. Name on the back: RILEY. Weapon: Adult.'));
  // Settings: owners and discount managers.
  assert.ok(!buttons(await boot().draw()).includes('Settings'));
  assert.ok(buttons(await boot({ boss: true }).draw()).includes('Settings'));
  // A press the server did not offer is not sent, also when the page is asked for it by hand.
  const app = boot();
  await app.draw();
  for (const act of ['pos-adp-approve', 'pos-adp-order', 'pos-adp-hold-off', 'pos-adp-reopen', 'pos-adp-size-ok', 'pos-adp-pick', 'pos-adp-details', 'pos-adp-fee', 'pos-adp-hold', 'pos-adp-decline', 'pos-adp-takeback', 'pos-adp-fee-save', 'pos-adp-decline-save', 'pos-adp-takeback-save']) {
    await app.tap(act, { 'data-value': 'yes', 'data-item': 'weapon' });
  }
  assert.equal(app.writes().length, 0);
  assert.ok(!/adp-box/.test(app.page.card(app.ctx)));
});

test('each press sends only what was picked or typed, shows what the server said, and tells the register and Orders', async () => {
  const fresh = form({ headline: '', blockers: [], approved: { by: 'lead@example.test', on: '2027-01-13' }, items: [placed('uniform'), placed('weapon')] });
  const sent: Call[] = [];
  const app = boot({
    forms: [form({ may: { match: true, details: true, approve: true, fee: true, hold: true, holdOff: true, order: true, decline: true, reopen: true }, checkSize: true,
      suggestions: [{ id: RILEY, name: 'Riley Sample', schoolId: 'waunakee' }],
      twoForms: { receivedOn: '2027-01-20', uniformSize: '4', nameOnUniform: 'RILEY', weaponSize: 'adult' } })],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      sent.push(call);
      return { ok: true, status: 200, body: { on: true, message: 'Approved. Both items are on Orders.', application: fresh } };
    },
  });
  const again = async () => { app.crm.forms = [form({ ...app.crm.forms[0], items: [item('uniform'), item('weapon')] })]; app.page.reset(); await app.draw(); };
  const base = `/v1/pro-shop/adp-orders/${FORM}/`;
  await app.draw();

  // Approve: one tap, the answer is shown, the register and the Orders list are told.
  await app.tap('pos-adp-approve', { 'data-value': 'yes' });
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'approve', body: { approve: true } });
  let html = app.page.card(app.ctx);
  assert.ok(text(html).includes('Approved. Both items are on Orders.') && text(html).includes('On Orders. Needs ordering.'));
  assert.deepEqual([app.seen.cart, app.seen.admin, app.seen.desk], [1, 1, ['pos-desk-retry']]);

  await again();
  await app.tap('pos-adp-approve', { 'data-value': 'back' });
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'approve', body: { approve: false } });
  await again();
  await app.tap('pos-adp-order');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'order', body: {} });
  await again();
  await app.tap('pos-adp-hold-off');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'hold', body: { on: false } });
  await again();
  await app.tap('pos-adp-reopen');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'decline', body: { reopen: true } });
  await again();
  await app.tap('pos-adp-size-ok');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'details', body: { sizeChecked: true } });
  await again();
  await app.tap('pos-adp-use', { 'data-value': 'newer' });
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'details', body: { useForm: 'newer' } });
  await again();
  await app.tap('pos-adp-use', { 'data-value': 'first' });
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'details', body: { useForm: 'first' } });
  await again();
  await app.tap('pos-adp-use', { 'data-value': 'both' });
  assert.equal(sent.length, 0);

  // The boxes with a note: nothing is sent until Save, and Never mind sends nothing.
  for (const [open, save, label, press, body] of [
    ['pos-adp-fee', 'pos-adp-fee-save', 'How was the fee paid?', 'fee', { note: 'Paid by check 1042' }],
    ['pos-adp-hold', 'pos-adp-hold-save', 'Why is it on hold?', 'hold', { on: true, note: 'Paid by check 1042' }],
    ['pos-adp-decline', 'pos-adp-decline-save', 'Why is it declined?', 'decline', { note: 'Paid by check 1042' }],
  ] as const) {
    await again();
    await app.tap(open);
    html = app.page.card(app.ctx);
    assert.ok(text(html).includes(label) && buttons(html).includes('Never mind'), label);
    assert.equal(sent.length, 0);
    await app.tap('pos-adp-close');
    assert.ok(!text(app.page.card(app.ctx)).includes(label));
    await app.tap(open);
    assert.equal(app.type('pos-adp-note', '  Paid by check 1042 '), false);
    await app.tap(save);
    assert.deepEqual(sent.pop(), { method: 'POST', path: base + press, body });
  }

  // Pick student: the students of the family first, then a search. A name is never markup.
  await again();
  await app.tap('pos-adp-pick');
  html = app.page.card(app.ctx);
  assert.ok(text(html).includes('Students in families with this email.') && text(html).includes('Riley Sample'));
  assert.equal(app.type('pos-adp-q', 'rio'), true, 'the search draws again');
  html = app.page.card(app.ctx);
  assert.ok(html.includes('Rio &lt;b&gt; Other') && !html.includes('Rio <b>'));
  await app.tap('pos-adp-pick-one', { 'data-value': uid(902) });
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'match', body: { memberId: uid(902) } });

  // Fix details: only what changed is sent.
  await again();
  await app.tap('pos-adp-details');
  html = app.page.card(app.ctx);
  for (const label of ['Uniform size', 'Name on the back', 'Weapon size', 'Family wants Adidas', 'Youth', 'Adult', 'Save', 'Never mind']) assert.ok(text(html).includes(label), label);
  await app.tap('pos-adp-details-save');
  assert.equal(sent.length, 0, 'nothing changed, nothing sent');
  await app.tap('pos-adp-details');
  app.type('pos-adp-size', '000');
  app.type('pos-adp-name', ' S SAMPLE ');
  app.type('pos-adp-weapon', 'adult');
  app.type('pos-adp-adidas', true);
  await app.tap('pos-adp-details-save');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'details', body: { uniformSize: '000', nameOnUniform: 'S SAMPLE', adidas: true, weaponSize: 'adult' } });
  await again();
  await app.tap('pos-adp-details');
  app.type('pos-adp-size', '3');
  app.type('pos-adp-name', 'SAMPLE');
  app.type('pos-adp-weapon', 'youth');
  app.type('pos-adp-adidas', false);
  app.type('pos-adp-name', 'SAMPLE JR');
  await app.tap('pos-adp-details-save');
  assert.deepEqual(sent.pop(), { method: 'POST', path: base + 'details', body: { nameOnUniform: 'SAMPLE JR' } });
  assert.ok(app.seen.cart >= 10 && app.seen.cart === app.seen.admin);
});

test('hand over and take back: the sale number goes as it is, and no price, value or state is ever sent', async () => {
  const sent: Call[] = [];
  const items = [placed('uniform'), placed('weapon', 'picked_up')];
  const app: ReturnType<typeof boot> = boot({
    forms: [form({ headline: '', blockers: [], items: [placed('uniform'), placed('weapon', 'needs_ordering', { freeOnShelf: 1 })], may: { takeBack: true } })],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      sent.push(call);
      if (/\/void$/.test(call.path)) return { ok: true, status: 200, body: { on: true, voided: 1, message: 'Taken back. 1 went back on the shelf count.' } };
      // The CRM now has the weapon as picked up, also when the list is read again.
      app.crm.forms = [form({ headline: '', blockers: [], items, may: { takeBack: true } })];
      return { ok: true, status: 200, body: { on: true, message: 'Handed over. The shelf count went down by 1.', application: app.crm.forms[0] } };
    },
  });
  let html = await app.draw();
  assert.ok(text(html).includes('1 on the shelf at Waunakee.') && buttons(html).includes('Hand over from the shelf'));
  await app.tap('pos-adp-handover');
  assert.deepEqual(sent.pop(), { method: 'POST', path: `/v1/pro-shop/adp-orders/${FORM}/hand-over`, body: {} });
  html = app.page.card(app.ctx);
  assert.ok(text(html).includes('Handed over. The shelf count went down by 1.') && text(html).includes('On Orders. Picked up.') && !buttons(html).includes('Hand over from the shelf'));
  assert.deepEqual(app.seen.desk, ['pos-desk-retry']);

  // Take back opens a box with the note. A weapon the family has can go back on the count.
  await app.tap('pos-adp-takeback', { 'data-item': 'weapon' });
  html = app.page.card(app.ctx);
  // The box sits under both items, so its question and its button name the item.
  assert.ok(text(html).includes('Why take back the Dragon combat weapon?') && text(html).includes('Put the piece back on the shelf count') && buttons(html).includes('Never mind'));
  assert.ok(buttons(html).includes('Take back weapon') && !buttons(html).includes('Take back uniform'));
  assert.equal(sent.length, 0);
  app.type('pos-adp-note', 'Came back unused');
  app.type('pos-adp-restock', true);
  await app.tap('pos-adp-takeback-save');
  // The built route reads the number from the address as it is, so the colons are not encoded.
  assert.deepEqual(sent.pop(), { method: 'POST', path: `/v1/pro-shop/discounts/sales/adp:${FORM}:weapon/void`, body: { reason: 'Came back unused', restock: true } });
  assert.ok(text(app.page.card(app.ctx)).includes('Taken back. 1 went back on the shelf count.'));
  assert.deepEqual([app.seen.desk, app.seen.cart, app.seen.admin], [['pos-desk-retry', 'pos-desk-retry'], 2, 2]);
  // The uniform has no shelf box.
  await app.tap('pos-adp-takeback', { 'data-item': 'uniform' });
  html = app.page.card(app.ctx);
  assert.ok(!text(html).includes('Put the piece back on the shelf count'));
  assert.ok(text(html).includes('Why take back the uniform?') && buttons(html).includes('Take back uniform') && !buttons(html).includes('Take back weapon'));
  await app.tap('pos-adp-takeback-save');
  assert.deepEqual(sent.pop(), { method: 'POST', path: `/v1/pro-shop/discounts/sales/adp:${FORM}:uniform/void`, body: { reason: '', restock: false } });
  // A sale number that is not an ADP one is never sent.
  const odd = boot({ forms: [form({ items: [placed('uniform', 'needs_ordering', { saleKey: 'pos-0000000000000001/../x' }), placed('weapon')], may: { takeBack: true } })] });
  await odd.draw();
  await odd.tap('pos-adp-takeback', { 'data-item': 'uniform' });
  await odd.tap('pos-adp-takeback-save');
  assert.equal(odd.writes().length, 0);

  // Nothing any press sent carries a price, a value, an amount, a state or a status.
  const every = boot({ boss: true, forms: [form({ may: { match: true, details: true, approve: true, fee: true, hold: true, holdOff: true, order: true, decline: true, reopen: true, takeBack: true }, checkSize: true,
    items: [placed('uniform'), placed('weapon', 'needs_ordering', { freeOnShelf: 1 })] })], answer: call => (call.method === 'GET' ? undefined : { ok: false, status: 400, body: { error: { code: 'x', message: 'No. Nothing was changed.' } } }) });
  await every.draw();
  for (const [act, attrs] of [['pos-adp-approve', { 'data-value': 'yes' }], ['pos-adp-order', {}], ['pos-adp-hold-off', {}], ['pos-adp-reopen', {}], ['pos-adp-size-ok', {}], ['pos-adp-handover', {}],
    ['pos-adp-pick-one', { 'data-value': RILEY }]] as const) await every.tap(act, attrs);
  for (const [open, save] of [['pos-adp-fee', 'pos-adp-fee-save'], ['pos-adp-hold', 'pos-adp-hold-save'], ['pos-adp-decline', 'pos-adp-decline-save'], ['pos-adp-takeback', 'pos-adp-takeback-save']]) {
    await every.tap(open, { 'data-item': 'weapon' });
    every.type('pos-adp-note', 'A note for the record');
    await every.tap(save);
  }
  assert.equal(every.writes().length, 11);
  const FORBIDDEN = /cents|price|amount|value|total|tax|state|status|list|paid|free/i;
  for (const call of every.writes()) for (const key of Object.keys(call.body || {})) assert.doesNotMatch(key, FORBIDDEN, `${call.path} ${key}`);
  // A refusal is shown as the server wrote it, and nothing is said to have happened.
  assert.ok(text(every.page.card(every.ctx)).includes('No. Nothing was changed.'));
  assert.deepEqual([every.seen.cart, every.seen.desk], [0, []]);
});

test('no answer is never read as done, and a slow list never undoes a press', async () => {
  for (const dead of [null, { ok: false, status: 0, offline: true }, { ok: false, status: 502, body: null }]) {
    const app = boot({ forms: [form({ may: { order: true }, headline: 'Ready. Tap Order now.', blockers: [] })], answer: call => (call.method === 'GET' ? undefined : dead) });
    await app.draw();
    await app.tap('pos-adp-order');
    const seen = text(app.page.card(app.ctx));
    assert.ok(seen.includes('No answer came back. Refresh the page and look before you try again.'), JSON.stringify(dead));
    assert.ok(!seen.includes('On Orders') && seen.includes('Waiting.'));
    assert.deepEqual([app.seen.cart, app.seen.desk], [0, []]);
    await app.settle();
    assert.ok(app.calls.filter(call => call.method === 'GET').length >= 2, 'the form is read again');
  }
  // Two taps: the second is not sent while the first is on its way.
  let release: (value: unknown) => void = () => {};
  const slow = boot({ forms: [form({ may: { order: true, hold: true }, headline: 'Ready. Tap Order now.', blockers: [] })],
    answer: call => (call.method === 'GET' ? undefined : new Promise(resolve => { release = resolve; })) });
  await slow.draw();
  await slow.tap('pos-adp-order');
  assert.match(slow.page.card(slow.ctx), /data-act="pos-adp-order"[^>]* disabled/);
  await slow.tap('pos-adp-order');
  await slow.tap('pos-adp-hold');
  assert.equal(slow.writes().length, 1);
  release({ ok: true, status: 200, body: { on: true, message: 'On Orders.', application: form({ headline: '', blockers: [], items: [placed('uniform'), placed('weapon')] }) } });
  await slow.settle();
  assert.ok(text(slow.page.card(slow.ctx)).includes('On Orders.'));
  // Another person signs in: nothing of the first person is left on the page.
  slow.state.token = 'h.' + Buffer.from(JSON.stringify({ email: 'lead@example.test' })).toString('base64url') + '.s';
  assert.equal(slow.page.card(slow.ctx), '');
  await slow.settle();
  assert.ok(!text(slow.page.card(slow.ctx)).includes('On Orders. Needs ordering.') || slow.calls.filter(call => call.method === 'GET').length >= 2);
  // changed(): the list is read again, and the page keeps what it shows meanwhile.
  const app = boot();
  await app.draw();
  app.page.changed();
  assert.match(app.page.card(app.ctx), /Free ADP and Tiger Leaders items/);
  await app.settle();
  assert.equal(app.calls.filter(call => call.method === 'GET').length, 2);
  app.page.reset();
  assert.equal(app.page.card(app.ctx), '');
});

test('settings: owners and discount managers only, and only what changed is sent', async () => {
  const sent: Call[] = [];
  const app = boot({ boss: true, answer: (call) => {
    if (call.method !== 'PUT') return undefined;
    sent.push(call);
    if (call.body.staleAfterDays === 3) return { ok: false, status: 400, body: { error: { code: 'bad_setting', message: 'Type a number of days from 7 to 365. Nothing was saved.' } } };
    return { ok: true, status: 200, body: { on: true, message: 'Saved.', settings: SETTINGS() } };
  } });
  await app.draw();
  await app.tap('pos-adp-set', { 'data-id': 'settings' });
  let html = app.page.card(app.ctx);
  for (const label of ['Put cleared forms on Orders automatically', 'Ask to check the size after this many days', 'Youth Dragon', 'Adult Dragon', 'Extra uniform sizes', 'Extra Adidas cost shown to families', 'Save', 'Never mind']) {
    assert.ok(text(html).includes(label), label);
  }
  assert.match(html, /id="pos-adp-set-days"[^>]*value="60"/);
  assert.match(html, /id="pos-adp-set-adidas"[^>]*value="50\.00"/);
  // Nothing changed: nothing is sent.
  await app.tap('pos-adp-set-save', { 'data-id': 'settings' });
  assert.equal(sent.length, 0);
  await app.tap('pos-adp-set', { 'data-id': 'settings' });
  app.type('pos-adp-set-auto', false);
  app.type('pos-adp-set-days', '3');
  await app.tap('pos-adp-set-save', { 'data-id': 'settings' });
  assert.deepEqual(sent.pop(), { method: 'PUT', path: '/v1/pro-shop/adp-orders/settings', body: { autoPlace: false, staleAfterDays: 3 } });
  html = app.page.card(app.ctx);
  assert.ok(text(html).includes('Type a number of days from 7 to 365. Nothing was saved.') && /id="pos-adp-set-days"/.test(html), 'the box stays open with what was typed');
  app.type('pos-adp-set-auto', true);
  app.type('pos-adp-set-days', '45');
  app.type('pos-adp-set-youth', `${DRAGON}|Adult`);
  app.type('pos-adp-set-adult', '');
  app.type('pos-adp-set-sizes', '000, 00, 9, 10');
  await app.tap('pos-adp-set-save', { 'data-id': 'settings' });
  assert.deepEqual(sent.pop(), { method: 'PUT', path: '/v1/pro-shop/adp-orders/settings', body: {
    staleAfterDays: 45, weaponYouthItemId: DRAGON, weaponYouthVariant: 'Adult', weaponAdultItemId: null, weaponAdultVariant: '', uniformSizesExtra: ['000', '00', '9', '10'] } });
  assert.ok(text(app.page.card(app.ctx)).includes('Saved.'));
  // The one amount on this card is words only: what the form says an Adidas uniform costs more. It prices nothing.
  await app.settle();
  await app.tap('pos-adp-set', { 'data-id': 'settings' });
  app.type('pos-adp-set-adidas', '$55');
  await app.tap('pos-adp-set-save', { 'data-id': 'settings' });
  assert.deepEqual(sent.pop()?.body, { adidasExtraCents: 5500 });
  // A login that is not an owner or a discount manager has no way in.
  const plain = boot();
  await plain.draw();
  await plain.tap('pos-adp-set', { 'data-id': 'settings' });
  assert.ok(!/pos-adp-set-days/.test(plain.page.card(plain.ctx)));
});

test('the file has no confirm or alert, every act and every box id starts with pos-adp-, and no sentence has a dash or a semicolon', async () => {
  assert.doesNotMatch(SOURCE, /\bconfirm\s*\(|\balert\s*\(|\bprompt\s*\(/);
  assert.doesNotMatch(SOURCE, /innerHTML|localStorage|sessionStorage|document\.cookie|fetch\(/);
  for (const act of [...SOURCE.matchAll(/'(pos-[a-z-]+)'/g)].map(m => m[1])) assert.ok(act.startsWith('pos-adp-') || act === 'pos-desk-retry', act);
  for (const act of [...SOURCE.matchAll(/data-act="([^"' ]+)"/g)].map(m => m[1])) assert.ok(act.startsWith('pos-adp-'), act);
  for (const id of [...SOURCE.matchAll(/ id="([^"' ]+)"/g)].map(m => m[1])) assert.ok(id.startsWith('pos-adp-'), id);

  // Everything the card can draw, with every box open, is read as a person reads it.
  const full = { match: true, details: true, approve: true, fee: true, hold: true, holdOff: true, order: true, decline: true, reopen: true, takeBack: true };
  const pages: string[] = [];
  const forms = [
    form({ may: full, checkSize: true, sentTwice: true, secondFormOn: '2027-02-01', formSchoolId: 'verona', suggestions: [{ id: RILEY, name: 'Riley Sample', schoolId: 'waunakee' }],
      twoForms: { receivedOn: '2027-01-20', uniformSize: '4', nameOnUniform: 'RILEY', weaponSize: 'adult' }, fee: 'confirmed', feeNote: 'Paid by check', approved: { by: 'lead@example.test', on: '2027-01-13' } }),
    form({ id: OTHER, may: full, leftProgram: true, items: [placed('uniform', 'canceled'), placed('weapon', 'received', { freeOnShelf: 3 })] }),
    form({ id: uid(3), may: full, items: [item('uniform', { state: 'declined', note: 'Family changed its mind', closedBy: 'lead@example.test', closedOn: '2027-01-14' }), item('weapon', { state: 'taken_back', closedOn: '2027-01-15' })] }),
    form({ id: uid(4), may: full, items: [item('uniform', { state: 'had_before', note: 'This student is marked as already given the ADP free custom uniform.' }), placed('weapon', 'needs_ordering', { freeOnShelf: 0 })] }),
  ];
  for (const open of ['', 'pos-adp-pick', 'pos-adp-details', 'pos-adp-fee', 'pos-adp-hold', 'pos-adp-decline', 'pos-adp-takeback', 'pos-adp-set']) {
    const app = boot({ boss: true, more: true, school: 'all', forms, answer: call => (call.method === 'GET' ? undefined : { ok: false, status: 0 }) });
    await app.draw();
    if (open) await app.tap(open, { 'data-id': open === 'pos-adp-set' ? 'settings' : open === 'pos-adp-takeback' ? OTHER : FORM, 'data-item': 'weapon' });
    if (open === 'pos-adp-pick') app.type('pos-adp-q', 'zzz');
    pages.push(app.page.card(app.ctx));
    assert.ok(open === '' || /adp-box/.test(pages[pages.length - 1]), open);
    if (open === 'pos-adp-fee') { await app.tap('pos-adp-fee-save'); pages.push(app.page.card(app.ctx)); }
  }
  pages.push(await boot({ forms: [] }).draw());
  const read2 = text(pages.join(' '));
  for (const mark of ['—', '–', ' - ', ';', '…']) assert.ok(!read2.replace(/Loading…|Looking…/g, '').includes(mark), `"${mark}" in what the card draws`);
  // The same for every sentence written in the file, comments left out.
  const code = SOURCE.split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  for (const said of [...code.matchAll(/'((?:[^'\\]|\\.)*[a-z] (?:[^'\\]|\\.)*)'/g)].map(m => m[1]).filter(one => /[A-Z]/.test(one[0]) && !/[<>=]/.test(one))) {
    assert.doesNotMatch(said, /[—–;]| - /, said);
  }
  for (const act of acts(pages.join(' '))) assert.ok(act.startsWith('pos-adp-'), act);
  // The look: white, the page's own colors, and a phone layout. No new color is brought in.
  assert.doesNotMatch(CSS, /#(?!fff\b)[0-9a-f]{3,8}\b/i);
  assert.match(CSS, /background: #fff/);
  assert.match(CSS, /@media \(max-width: 700px\)/);
  assert.doesNotMatch(CSS, /!important/);
  // Both pages load the two files, the script before the Orders page.
  for (const page of ['../index.html', '../preview/staff.html']) {
    const html = read(page);
    assert.match(html, /ui\/adp-orders\.css/);
    assert.ok(html.indexOf('ui/adp-orders.js') > 0 && html.indexOf('ui/adp-orders.js') < html.indexOf('ui/pos-desk.js'), page);
  }
});

// --- Fixes after the reviews ------------------------------------------------------------------------

test('on the Go Ninja side the card is an empty string and nothing is asked', async () => {
  const ninja = boot({ side: 'goninja' });
  assert.equal(await ninja.draw(), '');
  assert.equal(ninja.calls.length, 0);
  // A tap that reaches it there sends nothing.
  await ninja.tap('pos-adp-order');
  assert.equal(ninja.calls.length, 0);
  // The LVLUP side, an owner who sees both sides, and a page with no side switcher draw it.
  for (const side of ['lvlup', 'both', '']) {
    const app = boot({ side });
    assert.match(await app.draw(), /Free ADP and Tiger Leaders items/, side);
    assert.equal(app.calls.length, 1, side);
  }
});

test('every box keeps the cursor while the page is drawn again, and a box that opens takes the cursor', async () => {
  const every = { match: true, details: true, approve: true, fee: true, hold: true, decline: true, takeBack: true };
  const app = boot({ boss: true, forms: [form({ may: every, items: [item('uniform'), placed('weapon', 'needs_ordering', { freeOnShelf: 1 })] })] });
  await app.draw();
  // The page keeps the cursor only in a box that says which one it is (data-caret, ui/staff.js noteCursor).
  const boxes: Array<[string, Row, string[], string]> = [
    ['pos-adp-pick', {}, ['pos-adp-q'], 'pos-adp-q'],
    ['pos-adp-details', {}, ['pos-adp-size', 'pos-adp-name'], 'pos-adp-size'],
    ['pos-adp-fee', {}, ['pos-adp-note'], 'pos-adp-note'],
    ['pos-adp-hold', {}, ['pos-adp-note'], 'pos-adp-note'],
    ['pos-adp-decline', {}, ['pos-adp-note'], 'pos-adp-note'],
    ['pos-adp-takeback', { 'data-item': 'weapon' }, ['pos-adp-note'], 'pos-adp-note'],
    ['pos-adp-set', {}, ['pos-adp-set-days', 'pos-adp-set-youth', 'pos-adp-set-adult', 'pos-adp-set-sizes', 'pos-adp-set-adidas'], 'pos-adp-set-auto'],
  ];
  for (const [act, attrs, ids, first] of boxes) {
    app.focused.length = 0;
    app.onPage(first);
    await app.tap(act, attrs);
    const html = app.page.card(app.ctx);
    for (const id of ids) assert.match(html, new RegExp(`<(input|select) id="${id}" data-caret="${id}"`), `${act} ${id}`);
    assert.deepEqual(app.focused, [first], act);
    await app.tap('pos-adp-close');
  }
  // With the uniform already placed, Fix details starts at the weapon.
  const weapon = boot({ forms: [form({ may: { details: true }, items: [placed('uniform'), item('weapon')] })] });
  await weapon.draw();
  weapon.onPage('pos-adp-size', 'pos-adp-weapon');
  await weapon.tap('pos-adp-details');
  assert.deepEqual(weapon.focused, ['pos-adp-weapon']);
  // A box that is not on the page is left alone, and so is a page with no boxes at all.
  const bare = boot({ forms: [form({ may: { hold: true } })] });
  await bare.draw();
  await bare.tap('pos-adp-hold');
  assert.deepEqual(bare.focused, []);
  assert.match(bare.page.card(bare.ctx), /id="pos-adp-note"/);
});

test('after a press the cursor goes to the form, so what the server said is on the screen', async () => {
  const fresh = form({ approved: { by: 'lead@example.test', on: '2027-01-13' }, headline: 'Waiting for the upgrade fee.', blockers: ['fee'], may: { approve: true, hold: true } });
  let refuse = false;
  const app = boot({
    forms: [form({ may: { approve: true, hold: true } })],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      if (refuse) return { ok: false, status: 400, body: { error: { code: 'needs_note', message: 'Say why it is on hold. Nothing was changed.' } } };
      return { ok: true, status: 200, body: { on: true, message: 'Approved.', application: fresh } };
    },
  });
  const html = await app.draw();
  // The block can take the cursor, and the page keeps it there when the list under it is drawn again.
  assert.match(html, new RegExp(`<article class="adp-form" id="pos-adp-form-${FORM}" tabindex="-1" data-caret="pos-adp-form-${FORM}" data-form="${FORM}">`));
  app.onPage('pos-adp-form-' + FORM);
  await app.tap('pos-adp-approve', { 'data-value': 'yes' });
  assert.deepEqual(app.focused, ['pos-adp-form-' + FORM]);
  // A press that is refused with its box open leaves the cursor in the box, next to what the server said.
  refuse = true;
  app.onPage('pos-adp-note');
  await app.tap('pos-adp-hold');
  app.focused.length = 0;
  app.onPage('pos-adp-note', 'pos-adp-form-' + FORM);
  await app.tap('pos-adp-hold-save');
  assert.deepEqual(app.focused, ['pos-adp-note']);
  assert.ok(text(app.page.card(app.ctx)).includes('Say why it is on hold. Nothing was changed.'));
  assert.match(CSS, /\.adp-form:focus:not\(:focus-visible\)[^{]*\{ outline: none; \}/);
});

test('what the server said is still shown when the form moved to the other tab', async () => {
  const done = form({ headline: '', blockers: [], items: [placed('uniform', 'picked_up'), placed('weapon', 'picked_up')] });
  const app: ReturnType<typeof boot> = boot({
    forms: [form({ headline: '', blockers: [], items: [placed('uniform', 'picked_up'), placed('weapon', 'needs_ordering', { freeOnShelf: 1 })] })],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      // The last open item is handed over: the CRM has the form under Done from now on.
      app.crm.forms = [];
      app.crm.done = [done];
      return { ok: true, status: 200, body: { on: true, message: 'Handed over. The shelf count went down by 1.', application: done } };
    },
  });
  await app.draw();
  await app.tap('pos-adp-handover');
  // The list was read again and no longer has the form. The answer stays, with the student's name and where the form went.
  await app.settle();
  let html = app.page.card(app.ctx);
  assert.ok(!html.includes(`data-form="${FORM}"`));
  // The line has the id the form had, so the cursor the page keeps (data-caret) lands on it.
  assert.match(html, new RegExp(`<p class="meta adp-ok adp-left" id="pos-adp-form-${FORM}" tabindex="-1" data-caret="pos-adp-form-${FORM}" role="status">Riley Sample: Handed over\\. The shelf count went down by 1\\. This form is now under Done\\.</p>`));
  assert.ok(text(html).includes('No forms are waiting.'));
  // On the Done tab the form is there with its own answer, and the line at the top is not repeated.
  await app.tap('pos-adp-show', { 'data-value': 'done' });
  await app.settle();
  html = app.page.card(app.ctx);
  assert.ok(html.includes(`data-form="${FORM}"`) && !html.includes('adp-left'));

  // Declined: every waiting item is closed, so the form moves to Done.
  const declined = form({ headline: '', blockers: [], items: [item('uniform', { state: 'declined' }), item('weapon', { state: 'declined' })], may: { reopen: true } });
  const other: ReturnType<typeof boot> = boot({
    forms: [form({ may: { decline: true } })],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      other.crm.forms = [];
      other.crm.done = [declined];
      return { ok: true, status: 200, body: { on: true, message: 'Declined.', application: declined } };
    },
  });
  await other.draw();
  await other.tap('pos-adp-decline');
  // The box says how far the decline goes.
  assert.ok(text(other.page.card(other.ctx)).includes('Why is it declined? This declines every item still waiting on this form.'));
  other.type('pos-adp-note', 'Family changed its mind');
  await other.tap('pos-adp-decline-save');
  await other.settle();
  assert.ok(text(other.page.card(other.ctx)).includes('Riley Sample: Declined. This form is now under Done.'));
  // Opened again from Done, it is back under Open.
  const back: ReturnType<typeof boot> = boot({
    forms: [], done: [declined],
    answer: (call) => {
      if (call.method === 'GET') return undefined;
      back.crm.done = [];
      back.crm.forms = [form()];
      return { ok: true, status: 200, body: { on: true, message: 'Open again.', application: form() } };
    },
  });
  await back.draw();
  await back.tap('pos-adp-show', { 'data-value': 'done' });
  await back.settle();
  await back.tap('pos-adp-reopen');
  await back.settle();
  assert.ok(text(back.page.card(back.ctx)).includes('Riley Sample: Open again. This form is now under Open.'));
  // A form that stays in its list has no line at the top.
  const stays = boot({ forms: [form({ may: { approve: true } })], answer: (call) => (call.method === 'GET' ? undefined : { ok: true, status: 200, body: { on: true, message: 'Approved.', application: form({ approved: { by: 'lead@example.test', on: '2027-01-13' } }) } }) });
  await stays.draw();
  await stays.tap('pos-adp-approve', { 'data-value': 'yes' });
  await stays.settle();
  assert.ok(!stays.page.card(stays.ctx).includes('adp-left') && text(stays.page.card(stays.ctx)).includes('Approved.'));
});

test('a list that did not load says so, keeps the tabs, and has a Try again button', async () => {
  let broken = false;
  const app = boot({
    forms: [form()], done: [form({ id: OTHER, headline: '', blockers: [], items: [placed('uniform', 'picked_up'), placed('weapon', 'picked_up')] })],
    answer: (call) => (broken && call.method === 'GET' && /show=done/.test(call.path) ? { ok: false, status: 500, body: null } : undefined),
  });
  await app.draw();
  broken = true;
  await app.tap('pos-adp-show', { 'data-value': 'done' });
  await app.settle();
  let html = app.page.card(app.ctx);
  // The card stays, with its heading and both tabs, and says what happened.
  assert.match(html, /<section class="card adp" aria-label="Free ADP and Tiger Leaders items">/);
  assert.ok(text(html).includes('The list of free items did not load. Nothing was changed.'));
  assert.deepEqual(buttons(html), ['Open', 'Done', 'Try again']);
  assert.match(html, /<button type="button" class="big[^"]*" data-act="pos-adp-retry"/);
  // Drawing it again does not ask again by itself inside the minute.
  const asked = app.calls.length;
  app.page.card(app.ctx);
  assert.equal(app.calls.length, asked);
  // Try again asks now, and the card says it is loading. While it fails the card says so again.
  await app.tap('pos-adp-retry');
  assert.equal(app.calls.length, asked + 1);
  await app.settle();
  assert.ok(text(app.page.card(app.ctx)).includes('The list of free items did not load. Nothing was changed.'));
  broken = false;
  await app.tap('pos-adp-retry');
  await app.settle();
  assert.ok(text(app.page.card(app.ctx)).includes('On Orders. Picked up.'));
  // The other tab still works from the error.
  broken = true;
  app.page.reset();
  await app.draw();
  await app.tap('pos-adp-show', { 'data-value': 'done' });
  await app.settle();
  assert.ok(text(app.page.card(app.ctx)).includes('The list of free items did not load.'));
  await app.tap('pos-adp-show', { 'data-value': 'open' });
  await app.settle();
  assert.ok(text(app.page.card(app.ctx)).includes('Waiting for a school lead to approve.'));
  // Before the first good answer nothing is drawn, as before.
  const first = boot({ answer: () => ({ ok: false, status: 500, body: null }) });
  assert.equal(await first.draw(), '');
});

test('a Tiger Leaders form says Tiger Leaders, a matched form says how it was matched, and the uniform keeps its size on the card', async () => {
  // The wording follows the program of the form, on both items.
  const tigers = text(await boot({ forms: [form({ program: 'tiger-leaders' })] }).draw());
  assert.ok(tigers.includes('Value $199.00. Free with Tiger Leaders.') && tigers.includes('Value $45.00. Free with Tiger Leaders.'));
  assert.ok(!tigers.includes('Free with ADP'), tigers);
  const adp = text(await boot({ forms: [form()] }).draw());
  assert.ok(adp.includes('Value $199.00. Free with ADP.') && !adp.includes('Free with Tiger Leaders'));
  // The card has both programs in its name.
  assert.match(await boot().draw(), /<h3>Free ADP and Tiger Leaders items<\/h3>/);

  // Matched by itself, picked by staff, and not matched.
  assert.ok(adp.includes('Matched to Riley Sample by the email and the name on the form.'));
  const picked = text(await boot({ forms: [form({ matchedBy: 'staff' })] }).draw());
  assert.ok(picked.includes('Student picked by staff.') && !picked.includes('Matched to'));
  const nobody = await boot({ forms: [form({ student: null, matchedBy: null, headline: 'Pick the student.', may: { match: true } })] }).draw();
  assert.ok(!text(nobody).includes('Matched to') && !text(nobody).includes('picked by staff'));
  assert.deepEqual(buttons(nobody).filter(one => one !== 'Open' && one !== 'Done'), ['Pick student']);
  assert.ok(buttons(await boot({ forms: [form({ may: { match: true } })] }).draw()).includes('Pick another student'));

  // Once the uniform is on Orders the size and the name are still on the card.
  const onOrders = text(await boot({ forms: [form({ headline: '', blockers: [], items: [placed('uniform'), placed('weapon')] })] }).draw());
  assert.ok(onOrders.includes('On Orders. Needs ordering. Value $199.00. Free with ADP. Size 3. Name on the back: SAMPLE.'), onOrders);
  assert.ok(!onOrders.includes('An Adidas uniform is'), 'the Adidas line is for a uniform that still waits');

  // Youth and Adult are sizes of one item, so the shelf count says it is for both.
  const sized = text(await boot({ forms: [form({ items: [placed('uniform'), placed('weapon', 'needs_ordering', { freeOnShelf: 2, shelfAllSizes: true })] })] }).draw());
  assert.ok(sized.includes('2 on the shelf at Waunakee, Youth and Adult together. Check the size before you hand it over.'), sized);

  // Not offered: the server's sentence is the headline, and no button is drawn that the server did not offer.
  const refusal = 'Tiger Leaders is not offered at DeForest. Nothing will be ordered. A school lead declines this form.';
  const deforest = await boot({ forms: [form({ program: 'tiger-leaders', schoolId: 'deforest', formSchoolId: 'deforest', headline: refusal, blockers: ['not_offered', 'approval', 'fee'], notOffered: true, may: { match: true, decline: true } })] }).draw();
  assert.ok(text(deforest).includes(refusal));
  assert.deepEqual(buttons(deforest).filter(one => one !== 'Open' && one !== 'Done'), ['Pick another student', 'Decline']);
});

test('on a held form Take off hold is the main button, and Approve is drawn only when the server offers it', async () => {
  const held = form({ hold: { by: 'desk@example.test', on: '2027-01-13', note: 'Mom checks the size' }, headline: 'On hold. Mom checks the size. A school lead can take it off.', blockers: ['hold', 'approval', 'fee'],
    may: { details: true, holdOff: true, decline: true } });
  const html = await boot({ forms: [held] }).draw();
  assert.deepEqual(buttons(html).filter(one => one !== 'Open' && one !== 'Done'), ['Fix details', 'Take off hold', 'Decline']);
  assert.match(html, /<button type="button" class="big primary" data-act="pos-adp-hold-off"/);
  assert.equal((html.match(/class="big primary"/g) || []).length, 1, 'one main button');
  // A tap on Approve or The fee is paid that the server did not offer sends nothing.
  const app = boot({ forms: [held] });
  await app.draw();
  await app.tap('pos-adp-approve', { 'data-value': 'yes' });
  await app.tap('pos-adp-fee');
  assert.equal(app.writes().length, 0);
});

test('only the first three forms are drawn until somebody asks for all, and the two items sit side by side', async () => {
  const many = [1, 2, 3, 4, 5].map(n => form({ id: uid(n), applicantName: `Student ${n}`, student: { id: uid(900 + n), name: `Student ${n}` } }));
  const app = boot({ forms: many });
  let html = await app.draw();
  assert.equal((html.match(/<article class="adp-form"/g) || []).length, 3);
  assert.ok(text(html).includes('2 more forms.') && buttons(html).includes('Show all 5 forms'));
  const asked = app.calls.length;
  await app.tap('pos-adp-all', { 'data-id': '', 'data-value': 'yes' });
  html = app.page.card(app.ctx);
  assert.equal((html.match(/<article class="adp-form"/g) || []).length, 5);
  assert.ok(buttons(html).includes('Show fewer') && !text(html).includes('more forms.'));
  await app.tap('pos-adp-all', { 'data-id': '', 'data-value': 'no' });
  assert.equal((app.page.card(app.ctx).match(/<article class="adp-form"/g) || []).length, 3);
  assert.deepEqual([app.calls.length, app.writes().length], [asked, 0], 'folding asks nothing and sends nothing');
  // Three forms or fewer: no fold line at all. Four: "1 more form."
  assert.ok(!/pos-adp-all/.test(await boot({ forms: many.slice(0, 3) }).draw()));
  assert.ok(text(await boot({ forms: many.slice(0, 4) }).draw()).includes('1 more form.'));
  // A folded form that the server just answered about is drawn, so the answer is on the screen.
  const last = boot({ forms: many.map((one, at) => (at === 4 ? { ...one, may: { ...one.may, hold: true } } : one)),
    answer: call => (call.method === 'POST' ? { ok: false, status: 409, body: { on: true, error: { code: 'x', message: 'That did not work here.' } } } : undefined) });
  await last.draw();
  await last.tap('pos-adp-all', { 'data-id': '', 'data-value': 'yes' });
  await last.tap('pos-adp-hold', { 'data-id': uid(5) });
  await last.tap('pos-adp-all', { 'data-id': '', 'data-value': 'no' });
  html = last.page.card(last.ctx);
  assert.equal((html.match(/<article class="adp-form"/g) || []).length, 4, 'the form with the open box stays on the page');
  assert.match(html, new RegExp(`data-form="${uid(5)}"`));
  // The uniform and the weapon share one row on a wide screen, and stack on a phone.
  assert.match(html, /<div class="adp-items"><div class="adp-item">/);
  assert.match(CSS, /\.adp-items \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(CSS, /@media \(max-width: 700px\) \{\s*\.adp-items \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});
