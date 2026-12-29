/**
 * Pro Shop discounts and free items: the card on Inventory and the report card on Sales, against a
 * made-up CRM that answers the way crm/src/shop-discount-routes.ts and shop-discount-report.ts do.
 * The page may only show what the server said, and only send what was picked and typed.
 * Invented people only. Nothing here reaches a network or a card.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ruleWords, type RuleInWords } from '../src/shop-discounts.ts';

type Row = Record<string, any>;
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const SOURCE = read('../ui/shop-discount-admin.js');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WEAPON = uid(11);
const TEE = uid(12);
const CAP = uid(13);
const RILEY = uid(901);
const AVERY = uid(902);
const ADP_RULE = uid(501);
const NIGHT_RULE = uid(502);

const ITEMS = [
  { id: WEAPON, name: 'Combat Weapon Dragon', category: 'Weapons', group: 'Dragon', sizes: ['Youth', 'Adult'], brand: 'lvlup' },
  { id: TEE, name: 'Team <b>Tee', category: 'Apparel', group: null, sizes: ['S', 'M'], brand: 'lvlup' },
  { id: CAP, name: 'Cap', category: 'Apparel', group: null, sizes: [], brand: 'lvlup' },
];
const STYLES = [{ code: 'ata-mid', name: 'ATA Middleweight' }];
const SCHOOLS = [{ id: 'waunakee', name: 'Waunakee', brand: 'lvlup' }, { id: 'verona', name: 'Verona', brand: 'lvlup' }, { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'goninja' }];
const PEOPLE = [{ id: RILEY, first: 'Riley', last: 'Sample', school: 'waunakee' }, { id: AVERY, first: 'Avery', last: 'O<b>ther', school: 'verona' }];

/** What the server calls one thing a discount covers. */
function targetName(target: Row): string {
  if (target.target === 'category') return `the category ${target.category}`;
  if (target.target === 'group') return `the product ${target.productGroup}`;
  if (target.target === 'custom') return target.customProduct === 'belt' ? 'a custom belt' : target.customStyle ? 'a custom ATA Middleweight uniform' : 'a custom uniform';
  const name = ITEMS.find(item => item.id === target.itemId)?.name || 'an item that is gone';
  return target.target === 'variant' ? `${name} in ${target.variant}` : name;
}
const inWords = (rule: Row, memberName: string | null = null) => ruleWords({
  ...(rule as RuleInWords), capStyleName: rule.capStyle ? 'ATA Middleweight' : null, covers: rule.targets.map(targetName), memberName,
});
function savedRule(over: Row = {}): Row {
  const rule: Row = {
    id: ADP_RULE, name: 'ADP free combat weapon', code: null, kind: 'comp', percent: null, amountCents: null, amountPer: null, capCents: null, capStyle: null,
    appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'tiers', planGroups: ['adp', 'tigers'], memberId: null, perMemberLimit: 1, totalLimit: null, piecesPerUse: 1,
    startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'], reasonRequired: false, emailFamily: false, systemKey: 'adp_weapon', active: true,
    createdBy: null, updatedBy: null, updatedAt: null, memberName: null, coversNothing: false, usedCount: 3, marksCount: 2,
    targets: [{ id: uid(601), target: 'variant', category: null, productGroup: null, itemId: WEAPON, variant: 'Youth', customProduct: null, customStyle: null }],
    ...over,
  };
  rule.targets = rule.targets.map((target: Row) => ({ ...target, name: targetName(target), live: true }));
  rule.words = inWords(rule, rule.memberName);
  return rule;
}
const NIGHT = () => savedRule({
  id: NIGHT_RULE, name: 'Team <i>night', code: 'TEAM10', kind: 'percent', percent: 10, appliesTo: 'all', audience: 'anyone', planGroups: [], perMemberLimit: null, piecesPerUse: null,
  // A school this login cannot see stays on the discount when it is saved again.
  locationIds: ['waunakee', 'deforest'], applyRoles: ['front_desk'], systemKey: null, active: false, usedCount: 0, marksCount: 0, targets: [],
});

const use = (over: Row = {}): Row => ({
  id: uid(701), saleKey: 'pos-sale-0001', stockLine: 0, ruleId: ADP_RULE, ruleName: 'ADP free combat weapon', code: null, kind: 'comp', locationId: 'waunakee', school: 'Waunakee',
  memberId: RILEY, studentName: 'Riley <b>Sample', buyerName: 'Riley Sample', itemName: 'Combat Weapon Dragon', variant: 'Youth', qty: 1, listUnitCents: 4500, listCents: 4500,
  offCents: 4500, paidCents: 0, free: true, reason: null, overLimit: false, actorEmail: 'desk@example.test', source: 'desk', on: '2026-12-28', at: '2026-12-28T21:05:00.000Z',
  orderKey: 'sale:pos-sale-0001:0', orderStatus: 'needs_ordering', ...over,
});
const sums = (over: Row = {}) => ({ uses: 2, lines: 2, pieces: 3, retailCents: 8499, offCents: 4900, freeLines: 1, freePieces: 1, freeCents: 4500, partialLines: 1, partialCents: 400, ...over });

type Call = { method: string; path: string; body?: any };
type Over = {
  on?: boolean; role?: string; school?: string; schools?: string[]; live?: boolean; rules?: Row[]; freeEmailOn?: boolean; noBlob?: boolean; findPeople?: boolean;
  /** This login is on the list of who may give by hand and take back. */
  hand?: boolean;
  answer?: (call: Call) => unknown; report?: (search: URLSearchParams) => Row;
};

function boot(over: Over = {}) {
  const fields: Record<string, any> = {};
  const files: Array<{ name: string; text: string }> = [];
  const context: Record<string, any> = {
    console, Intl, Date, Promise, URLSearchParams, JSON, atob,
    setTimeout: (fn: () => void) => { Promise.resolve().then(fn); return 0; },
    document: {
      getElementById: (id: string) => fields[id] || null,
      createElement: () => { const link: Row = { click() { files.push({ name: link.download, text: link.href }); } }; return link; },
    },
  };
  if (!over.noBlob) {
    context.Blob = class { text: string; constructor(parts: string[]) { this.text = parts.join(''); } };
    context.URL = { createObjectURL: (blob: Row) => blob.text, revokeObjectURL() {} };
  }
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'shop-discount-admin.js' });
  const page = context.CrmShopDiscountAdmin;

  const role = over.role || 'owner';
  const boss = role === 'owner' || role === 'manager';
  const crm = {
    rules: over.rules || [savedRule(), NIGHT()],
    admins: [{ email: 'cat@example.test', addedBy: 'owner@example.test', addedAt: '2026-12-28T15:00:00.000Z' }],
    givers: [] as Row[],
    marks: [{ memberId: AVERY, name: 'Avery O<b>ther', locationId: 'verona', why: 'earlier', note: 'Given before the CRM kept track.', addedBy: null, addedAt: '2026-12-20T15:00:00.000Z' }] as Row[],
    serial: 800,
  };
  const calls: Call[] = [];
  const toasts: string[] = [];
  const state = { school: over.school ?? 'waunakee', token: 'token', renders: 0 };
  const ok = (body: Row) => ({ ok: true, status: 200, body });
  const no = (status: number, code: string, message: string) => ({ ok: false, status, body: { error: { code, message } } });

  function listBody(locationId: string): Row {
    const usable = crm.rules.filter(rule => rule.active && !rule.coversNothing && (boss || rule.applyRoles.includes(role)));
    const out: Row = {
      on: true, locationId, role, mayManage: boss, mayManual: over.hand === true, mayHand: over.hand === true, usedUp: [], freeEmailOn: over.freeEmailOn === true,
      rules: usable.map(rule => ({ id: rule.id, name: rule.name, kind: rule.kind, words: rule.words, hasCode: !!rule.code })),
    };
    if (!boss) return out;
    Object.assign(out, {
      allRules: crm.rules, items: ITEMS, categories: ['Apparel', 'Weapons'], groups: ['Dragon'], customStyles: STYLES,
      planGroups: [{ code: 'standard', name: 'Standard' }, { code: 'adp', name: 'ADP' }, { code: 'legacy', name: 'Legacy' }, { code: 'tigers', name: 'Tiger Leaders' }],
      schools: SCHOOLS, applyRoles: [{ code: 'front_desk', name: 'Front desk' }, { code: 'coach', name: 'Instructors' }, { code: 'school_lead', name: 'School leads' }],
    });
    if (role === 'owner') Object.assign(out, { admins: crm.admins, givers: crm.givers });
    return out;
  }

  function answer(call: Call): unknown {
    const url = new URL('http://crm.test' + call.path);
    const body = call.body || {};
    if (over.on === false) return call.method === 'GET' ? ok({ on: false }) : no(409, 'discounts_off', 'Discounts are not on yet. Nothing was saved.');
    if (url.pathname === '/v1/pro-shop/discounts' && call.method === 'GET') {
      const school = url.searchParams.get('locationId') || '';
      if (over.schools && !over.schools.includes(school)) return no(403, 'forbidden', 'That school is outside your access.');
      return ok(listBody(school));
    }
    if (url.pathname === '/v1/pro-shop/discounts') {
      const before = crm.rules.find(rule => rule.id === body.id);
      const { locationId, ...kept } = body;
      const saved = savedRule({ ...(before || { usedCount: 0, marksCount: 0, systemKey: null }), ...kept, id: body.id || uid(++crm.serial), code: body.code || null,
        targets: body.targets.map((target: Row, index: number) => ({ ...target, id: uid(650 + index) })), coversNothing: body.appliesTo === 'chosen' && !body.targets.length,
        memberName: body.memberId ? 'Riley Sample' : null });
      crm.rules = before ? crm.rules.map(rule => (rule.id === saved.id ? saved : rule)) : [...crm.rules, saved];
      return ok({ saved: true, id: saved.id, ...listBody(locationId) });
    }
    if (url.pathname === '/v1/pro-shop/discounts/admins') {
      crm.admins = crm.admins.filter(row => row.email !== body.email);
      if (!body.remove) crm.admins.push({ email: body.email, addedBy: 'owner@example.test', addedAt: '2026-12-28T16:00:00.000Z' });
      return ok({ saved: true, admins: crm.admins });
    }
    if (url.pathname === '/v1/pro-shop/discounts/givers') {
      crm.givers = crm.givers.filter(row => row.email !== body.email);
      if (!body.remove) crm.givers.push({ email: body.email, addedBy: 'owner@example.test', addedAt: '2026-12-28T16:00:00.000Z' });
      return ok({ saved: true, givers: crm.givers });
    }
    if (url.pathname === '/v1/pro-shop/discounts/marks' && call.method === 'GET') return ok({ on: true, marks: crm.marks });
    if (url.pathname === '/v1/pro-shop/discounts/marks') {
      crm.marks = crm.marks.filter(row => row.memberId !== body.memberId);
      if (body.action === 'add') crm.marks.push({ memberId: body.memberId, name: 'Riley Sample', locationId: 'waunakee', why: 'hand', note: body.note || null, addedBy: 'owner@example.test', addedAt: '2026-12-28T16:00:00.000Z' });
      return ok({ saved: true, marks: crm.marks });
    }
    if (url.pathname === '/v1/pro-shop/discounts/report') {
      const search = url.searchParams;
      if (search.get('format') === 'csv') return ok({ on: true, filename: 'discounts-and-free-items-2026-12-01-to-2026-12-28.csv', csv: 'Date,School\r\n2026-12-28,Waunakee\r\n', rowCount: 1 });
      const groupBy = search.get('groupBy') || 'rule';
      const rows = [use(), use({ id: uid(702), saleKey: 'pos-sale-0002', ruleId: null, ruleName: 'Discount', kind: 'percent', memberId: null, studentName: null, buyerName: 'Walk-in', itemName: 'Team <b>Tee', variant: 'M',
        qty: 2, listUnitCents: 2000, listCents: 4000, offCents: 400, paidCents: 3600, free: false, reason: 'Torn <i>seam', overLimit: true, actorEmail: 'cat@example.test', on: '2026-12-27', orderStatus: null })];
      return ok({
        on: true, from: search.get('from') || '2026-12-01', to: search.get('to') || '2026-12-28', locationId: search.get('locationId'), groupBy, freeOnly: search.get('freeOnly') === '1',
        schools: SCHOOLS.map(({ id, name }) => ({ id, name })), totals: sums(),
        groups: groupBy === 'month' ? [{ key: '2026-12', label: '2026-12', ...sums() }]
          : groupBy === 'staff' ? [{ key: 'desk@example.test', label: 'desk@example.test', ...sums({ uses: 1, pieces: 1, offCents: 4500 }) }, { key: 'cat@example.test', label: 'cat@example.test', ...sums({ uses: 1, pieces: 2, offCents: 400, freePieces: 0 }) }]
            : [{ key: ADP_RULE, label: 'ADP free combat weapon', ...sums({ uses: 1, pieces: 1, offCents: 4500 }) }, { key: 'hand', label: 'Given by hand', ...sums({ uses: 1, pieces: 2, offCents: 400, freePieces: 0 }) }],
        rows, more: false,
        ...(search.get('memberId') ? { student: { id: RILEY, name: 'Riley <b>Sample', given: [use()], rules: [
          { ruleId: ADP_RULE, name: 'ADP free combat weapon', kind: 'comp', limit: 1, used: 1, last: { on: '2026-12-28', how: 'sale' }, state: 'given' },
          { ruleId: uid(503), name: 'ADP free custom uniform', kind: 'comp', limit: 1, used: 0, last: null, state: 'owed' }] } } : {}),
        ...(over.report ? over.report(search) : {}),
      });
    }
    if (url.pathname.startsWith('/v1/pro-shop/discounts/sales/')) {
      const saleKey = decodeURIComponent(url.pathname.split('/')[5]);
      return ok({
        on: true, mayTakeBack: boss,
        sale: { saleKey, locationId: 'waunakee', memberId: RILEY, studentName: 'Riley <b>Sample', buyerName: 'Riley Sample', source: 'desk', listCents: 8500, offCents: 4500, paidCents: 4000, taxCents: 220, totalCents: 4220,
          status: 'done', actorEmail: 'desk@example.test', emailStatus: null, createdAt: '2026-12-28T21:05:00.000Z', settledAt: '2026-12-28T21:05:00.000Z' },
        uses: [{ id: uid(701), stockLine: 0, ruleId: ADP_RULE, ruleName: 'ADP free combat weapon', kind: 'comp', itemName: 'Combat Weapon Dragon', variant: 'Youth', qty: 1, listCents: 4500, offCents: 4500, paidCents: 0,
          reason: 'Second one, the first <b>broke', overLimit: true, actorEmail: 'desk@example.test', status: 'applied', voidBy: null, voidAt: null, voidReason: null, orderKey: `sale:${saleKey}:0`, orderLineId: uid(750), orderStatus: 'needs_ordering' },
        { id: uid(703), stockLine: 1, ruleId: null, ruleName: 'Discount', kind: 'percent', itemName: 'Cap', variant: '', qty: 1, listCents: 1000, offCents: 500, paidCents: 500, reason: 'Sun faded', overLimit: false,
          actorEmail: 'cat@example.test', status: 'void', voidBy: 'cat@example.test', voidAt: '2026-12-28T22:00:00.000Z', voidReason: 'Rang up by mistake', orderKey: `sale:${saleKey}:1`, orderLineId: null, orderStatus: null }],
      });
    }
    return no(404, 'not_found', 'Not found.');
  }

  const ctx: Row = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    money: (cents: number) => (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toFixed(2),
    school: (id: string) => ({ name: 'School ' + id }), people: () => PEOPLE, schoolId: () => state.school || 'all', live: over.live !== false, token: () => state.token,
    render() { state.renders += 1; }, toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      const call: Call = { method: opts?.method || 'GET', path, body: opts?.body === undefined ? undefined : JSON.parse(JSON.stringify(opts.body)) };
      calls.push(call);
      const said = over.answer?.(call);
      return Promise.resolve(said || answer(call));
    },
  };
  if (over.schools) ctx.schools = () => over.schools;
  if (over.findPeople) ctx.findPeople = (query: string) => ({ rows: PEOPLE.filter(person => person.first.toLowerCase().includes(query) || person.last.toLowerCase().includes(query)).map(person => ({ ...person, about: 'Parent Jordan' })), more: false, state: 'ready' });

  const wait = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
  const node = (attrs: Row) => ({ getAttribute: (name: string) => attrs[name] ?? null });
  /** A new draw puts what the page knows in every box, so what was typed before is in the page's memory or gone. */
  async function draw(which: 'card' | 'report' = 'card'): Promise<string> {
    await wait();
    page[which](ctx);
    await wait();
    const html = page[which](ctx);
    for (const id of Object.keys(fields)) delete fields[id];
    return html;
  }
  return {
    page, ctx, crm, calls, toasts, fields, files, state, wait, draw, doc: context.document as Row,
    tap: (act: string, attrs: Row = {}) => page.handle(act, node(attrs), ctx),
    type: (id: string, value: string) => { fields[id] = { id, value }; return page.onInput(fields[id]); },
    tick: (id: string, on = true) => { fields[id] = { id, checked: on }; return page.onInput(fields[id]); },
    posts: () => calls.filter(call => call.method === 'POST'),
    gets: (part: string) => calls.filter(call => call.method === 'GET' && call.path.includes(part)).map(call => call.path),
    text: (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, ' '),
  };
}

/** The form, opened on a new discount. */
async function adding(over: Over = {}) {
  const desk = boot(over);
  await desk.draw();
  desk.tap('pos-da-open');
  desk.tap('pos-da-new');
  return desk;
}

test('while the switch is off nothing is drawn, the page is not drawn again, and one question is all that is asked', async () => {
  const desk = boot({ on: false });
  assert.equal(await desk.draw(), '');
  assert.equal(await desk.draw('report'), '');
  assert.equal(await desk.draw(), '');
  assert.deepEqual(desk.calls.map(call => call.method + ' ' + call.path), ['GET /v1/pro-shop/discounts?locationId=waunakee']);
  assert.equal(desk.state.renders, 0);
  // A tap or a box of this page that somehow arrives does nothing and sends nothing.
  assert.equal(desk.tap('pos-da-new'), true);
  assert.equal(desk.tap('pos-da-save'), true);
  assert.equal(desk.tap('pos-da-report'), true);
  await desk.wait();
  assert.equal(desk.type('pos-da-name', 'Sneaky'), false);
  assert.equal(await desk.draw(), '');
  assert.equal(await desk.draw('report'), '');
  assert.equal(desk.calls.length, 1);
  assert.equal(desk.state.renders, 0);
  // Taps and boxes of other pages are not its own.
  assert.equal(desk.tap('pos-sales-open'), false);
  assert.equal(desk.type('pos-q', 'tee'), false);
});

test('a server from before discounts, a practice page, and a failed load draw nothing', async () => {
  const old = boot({ answer: () => ({ ok: false, status: 404, body: {} }) });
  assert.equal(await old.draw(), '');
  assert.equal(await old.draw('report'), '');
  assert.equal(old.calls.length, 1);
  const practice = boot({ live: false });
  assert.equal(await practice.draw(), '');
  assert.equal(await practice.draw('report'), '');
  assert.equal(practice.calls.length, 0);
  const down = boot({ answer: () => ({ ok: false, status: 0, body: null, offline: true }) });
  assert.equal(await down.draw(), '');
  assert.equal(down.state.renders, 0);
});

test('the server decides who sees which card', async () => {
  const desk = boot({ role: 'front_desk' });
  assert.equal(await desk.draw(), '');
  assert.equal(await desk.draw('report'), '');
  assert.equal(desk.tap('pos-da-new'), true);
  assert.equal(await desk.draw(), '');
  const coach = boot({ role: 'coach' });
  assert.equal(await coach.draw('report'), '');
  const lead = boot({ role: 'school_lead' });
  assert.equal(await lead.draw(), '');
  assert.match(await lead.draw('report'), /<summary data-act="pos-da-report">Discounts and free items<\/summary>/);
  const manager = boot({ role: 'manager' });
  const card = await manager.draw();
  assert.match(card, /<summary data-act="pos-da-open">Discounts and free items<\/summary>/);
  assert.doesNotMatch(card, /Who else may set up discounts|Who may give by hand and take back/);
  assert.match(await manager.draw('report'), /pos-da-report/);
  const owner = boot();
  assert.match(await owner.draw(), /<h3>Who else may set up discounts<\/h3>[\s\S]*<h3>Who may give by hand and take back<\/h3>/);
  // Both cards share one question.
  await owner.draw('report');
  assert.equal(owner.gets('/v1/pro-shop/discounts?').length, 1);
});

test('with every school picked at the top, the first school this login has answers', async () => {
  const told = boot({ school: '', schools: ['verona', 'waunakee'] });
  assert.match(await told.draw(), /pos-da-open/);
  assert.deepEqual(told.gets('discounts?'), ['/v1/pro-shop/discounts?locationId=verona']);
  // Without a list from the page it asks school by school until one is allowed.
  const guess = boot({ school: '', answer: call => (call.path.endsWith('=verona') ? null : call.path.includes('locationId=') ? { ok: false, status: 403, body: { error: { code: 'forbidden', message: 'That school is outside your access.' } } } : null) });
  assert.match(await guess.draw(), /pos-da-open/);
  assert.deepEqual(guess.gets('discounts?'), ['waunakee', 'eastmad', 'verona'].map(id => '/v1/pro-shop/discounts?locationId=' + id));
  // No school at all is the same as off.
  const none = boot({ school: '', answer: () => ({ ok: false, status: 403, body: { error: { code: 'forbidden', message: 'No.' } } }) });
  assert.equal(await none.draw(), '');
  assert.equal(none.calls.length, 6);
});

test('the list says each discount in the server\'s words, with its code, its use, and whether it is on', async () => {
  const desk = boot({ rules: [savedRule(), NIGHT(), savedRule({ id: uid(503), name: 'ADP free custom uniform', systemKey: 'adp_uniform', capStyle: 'ata-mid', targets: [], coversNothing: true, usedCount: 1, marksCount: 1 })] });
  const html = await desk.draw();
  assert.match(html, /<details class="card sda">/);
  assert.match(html, /<strong>ADP free combat weapon<\/strong> <span class="badge ok">On<\/span>/);
  assert.match(html, /Free\. Only Combat Weapon Dragon in Youth\. Only students on ADP and Tiger Leaders\. Once per student\. Front desk, instructors and school leads may use it\./);
  assert.match(html, /Used 3 times\. 2 students marked as already given\./);
  assert.match(html, /<strong>Team &lt;i&gt;night<\/strong> <span class="badge">Off<\/span><small>Code TEAM10<\/small>/);
  // After the server's words comes which side and which schools it is for, so a one-school discount does not read like one for all.
  assert.match(html, /10 percent off\. Every item but gift cards\. Front desk may use it\.<\/small><small>Only Waunakee and School deforest\.<\/small><small>Not used yet\./);
  assert.match(html, /school leads may use it\.<\/small><small>All LVLUP schools\.<\/small><small>Used 3 times\./);
  assert.match(html, /Used once\. 1 student marked as already given\.<\/small><small class="sda-nothing">Covers nothing now\. Choose Change and pick what it covers\./);
  assert.doesNotMatch(html, /<i>night|<b>/);
  // Marks only matter for a discount with a limit per student.
  assert.equal(html.match(/data-act="pos-da-marks"/g)?.length, 2);
  assert.match(html, /data-act="pos-da-toggle" data-id="[^"]+">Turn off<[\s\S]*data-act="pos-da-toggle" data-id="[^"]+">Turn on</);
  // The card stays open when the page is drawn again.
  desk.tap('pos-da-open');
  assert.match(await desk.draw(), /<details class="card sda" open>/);
  desk.tap('pos-da-open');
  assert.doesNotMatch(await desk.draw(), /<details class="card sda" open>/);
  const empty = boot({ rules: [] });
  assert.match(await empty.draw(), /No discount is set up yet\./);
});

test('a percent discount is saved with what was typed, and the line in words follows the typing', async () => {
  const desk = await adding();
  let html = await desk.draw();
  assert.match(html, /<h3>Add a discount<\/h3>/);
  assert.match(html, /<span id="pos-da-words">No percent is typed yet\. Every item but gift cards\. Only owners and discount managers may use it\.<\/span>/);
  assert.match(html, /id="pos-da-warn" role="status" hidden>/);
  // Nobody at the desk may use a new discount until the person setting it up says so.
  assert.doesNotMatch(html, /id="pos-da-role-[a-z_]+" checked/);
  assert.doesNotMatch(html, /pos-da-email/);
  desk.fields['pos-da-words'] = { textContent: '' };
  assert.equal(desk.type('pos-da-name', ' Team night '), false);
  assert.equal(desk.type('pos-da-code', 'team10'), false);
  assert.equal(desk.type('pos-da-percent', '15'), false);
  assert.equal(desk.type('pos-da-cap', '$20'), false);
  assert.equal(desk.tick('pos-da-role-front_desk'), false);
  assert.equal(desk.tick('pos-da-role-school_lead'), false);
  assert.equal(desk.tick('pos-da-school-verona'), false);
  assert.equal(desk.tick('pos-da-reason'), false);
  assert.equal(desk.type('pos-da-per', '2'), false);
  assert.equal(desk.type('pos-da-pieces', '3'), false);
  assert.equal(desk.type('pos-da-from', '2027-01-04'), false);
  assert.equal(desk.type('pos-da-to', '2027-01-10'), false);
  assert.equal(desk.fields['pos-da-words'].textContent,
    '15 percent off, at most $20.00 a piece. Every item but gift cards. Twice per student. 3 pieces each time. From January 4, 2027 to January 10, 2027. Front desk and school leads may use it. A reason is needed.');
  desk.tap('pos-da-save');
  // A second tap while it is being saved sends nothing more.
  desk.tap('pos-da-save');
  assert.match(await desk.draw(), /Team night/);
  assert.equal(desk.posts().length, 1);
  assert.equal(desk.posts()[0].path, '/v1/pro-shop/discounts');
  assert.deepEqual(desk.posts()[0].body, {
    locationId: 'waunakee', name: 'Team night', code: 'TEAM10', kind: 'percent', percent: 15, amountCents: null, amountPer: null, capCents: 2000, capStyle: null,
    appliesTo: 'all', brand: 'lvlup', locationIds: ['verona'], audience: 'anyone', planGroups: [], memberId: null, perMemberLimit: 2, totalLimit: null, piecesPerUse: 3,
    startsOn: '2027-01-04', endsOn: '2027-01-10', applyRoles: ['front_desk', 'school_lead'], reasonRequired: true, emailFamily: false, active: true, targets: [],
  });
  assert.deepEqual(desk.toasts, ['Saved.']);
  html = await desk.draw();
  assert.doesNotMatch(html, /sda-form/);
  assert.match(html, /<strong>Team night<\/strong> <span class="badge ok">On<\/span><small>Code TEAM10<\/small>/);
  // The answer of the save is the new list. Nothing was asked again.
  assert.equal(desk.gets('discounts?').length, 1);
});

test('a free item names its products, and one with no limit says so before it is saved', async () => {
  const desk = await adding({ freeEmailOn: true });
  assert.equal(desk.tick('pos-da-kind-comp'), true);
  let html = await desk.draw();
  // Free never follows "every item", a category, or a product group.
  assert.doesNotMatch(html, /pos-da-covers-|pos-da-add-category|pos-da-add-group|pos-da-percent/);
  assert.match(html, /A free item names its products, its sizes, or a custom uniform\. It cannot follow a category\./);
  assert.match(html, /Nothing is chosen yet\./);
  assert.match(html, /<span id="pos-da-words">Free\. Covers nothing now\. Only owners and discount managers may use it\.<\/span>/);
  assert.match(html, /id="pos-da-warn" role="status">This free item has no limit\. Staff could give it any number of times\.</);
  assert.match(html, /id="pos-da-email"/);
  assert.equal(desk.type('pos-da-item-q', 'DRAGON'), true);
  html = await desk.draw();
  assert.match(html, /<strong>Combat Weapon Dragon<\/strong><small>Weapons · Youth, Adult<\/small>/);
  assert.equal(html.match(/data-act="pos-da-add-item"/g)?.length, 3);
  assert.doesNotMatch(html, /sda-chosen/);
  desk.tap('pos-da-add-item', { 'data-id': WEAPON, 'data-size': 'Youth' });
  desk.tap('pos-da-add-item', { 'data-id': WEAPON, 'data-size': 'Youth' });
  // A size that is already chosen says so where its button was. The other size and Every size can still be added.
  desk.fields['pos-da-item-q'] = { id: 'pos-da-item-q', value: 'DRAGON' };
  html = await desk.draw();
  assert.match(html, /data-id="[^"]+">Every size<\/button><span class="sda-chosen">Youth is chosen<\/span><button type="button" class="big" data-act="pos-da-add-item" data-id="[^"]+" data-size="Adult">Adult<\/button>/);
  assert.equal(html.match(/data-act="pos-da-add-item"/g)?.length, 2);
  assert.equal(html.match(/data-act="pos-da-drop-target"/g)?.length, 1);
  assert.equal(desk.type('pos-da-item-q', 'tee'), true);
  html = await desk.draw();
  assert.match(html, /<strong>Team &lt;b&gt;Tee<\/strong>/);
  assert.equal(html.match(/data-act="pos-da-add-item"/g)?.length, 3);
  desk.tap('pos-da-add-item', { 'data-id': TEE });
  // With every size chosen, no size is offered again.
  desk.fields['pos-da-item-q'] = { id: 'pos-da-item-q', value: 'tee' };
  html = await desk.draw();
  assert.match(html, /<strong>Team &lt;b&gt;Tee<\/strong>[\s\S]*?<span class="sda-hit-acts"><span class="sda-chosen">Every size is chosen<\/span><\/span>/);
  assert.doesNotMatch(html, /data-act="pos-da-add-item"/);
  // An item with no sizes offers Add once. After that it reads Chosen, and a second tap adds nothing.
  desk.fields['pos-da-item-q'] = { id: 'pos-da-item-q', value: 'cap' };
  html = await desk.draw();
  assert.match(html, /<strong>Cap<\/strong>[\s\S]*?<span class="sda-hit-acts"><button type="button" class="big" data-act="pos-da-add-item" data-id="[^"]+">Add<\/button><\/span>/);
  desk.tap('pos-da-add-item', { 'data-id': CAP });
  desk.tap('pos-da-add-item', { 'data-id': CAP });
  desk.fields['pos-da-item-q'] = { id: 'pos-da-item-q', value: 'cap' };
  html = await desk.draw();
  assert.match(html, /<strong>Cap<\/strong>[\s\S]*?<span class="sda-hit-acts"><span class="sda-chosen">Chosen<\/span><\/span>/);
  assert.match(html, /<li><span>Cap<\/span>/);
  assert.equal(html.match(/data-act="pos-da-drop-target"/g)?.length, 3);
  desk.tap('pos-da-drop-target', { 'data-index': '2' });
  // Choosing every size takes the place of a single size of that item, so nothing is listed twice.
  desk.tap('pos-da-add-item', { 'data-id': WEAPON });
  html = await desk.draw();
  assert.match(html, /<li><span>Team &lt;b&gt;Tee<\/span>[\s\S]*<li><span>Combat Weapon Dragon<\/span>/);
  assert.doesNotMatch(html, /<li><span>Combat Weapon Dragon in Youth<\/span>/);
  desk.tap('pos-da-drop-target', { 'data-index': '1' });
  desk.tap('pos-da-drop-target', { 'data-index': '0' });
  desk.tap('pos-da-add-item', { 'data-id': WEAPON, 'data-size': 'Youth' });
  desk.tap('pos-da-add-item', { 'data-id': TEE });
  desk.fields['pos-da-add-style'] = { value: 'ata-mid' };
  desk.tap('pos-da-add-uniform');
  desk.tap('pos-da-add-belt');
  html = await desk.draw();
  // Each line of the list starts with a capital. The sentence in words keeps the small letter in the middle.
  assert.match(html, /<li><span>Combat Weapon Dragon in Youth<\/span>[\s\S]*<li><span>Team &lt;b&gt;Tee<\/span>[\s\S]*<li><span>A custom ATA Middleweight uniform<\/span>[\s\S]*<li><span>A custom belt<\/span>/);
  assert.match(html, /<span id="pos-da-words">[^<]*Combat Weapon Dragon in Youth, Team &lt;b&gt;Tee, a custom ATA Middleweight uniform and a custom belt\./);
  assert.equal(html.match(/data-act="pos-da-drop-target"/g)?.length, 4);
  // A style and the belt that are on the list say so. The style cannot be picked again, and the belt has no button.
  assert.match(html, /<option value="">Any style<\/option><option value="ata-mid" disabled>ATA Middleweight, chosen<\/option>/);
  assert.match(html, /<span class="meta">A custom belt<\/span><span class="sda-chosen">Chosen<\/span><\/div>/);
  assert.doesNotMatch(html, /data-act="pos-da-add-belt"/);
  // "Any style" takes the place of the one style, and then there is nothing left to pick.
  desk.fields['pos-da-add-style'] = { value: '' };
  desk.tap('pos-da-add-uniform');
  html = await desk.draw();
  assert.match(html, /<li><span>A custom uniform<\/span>/);
  assert.doesNotMatch(html, /<li><span>A custom ATA Middleweight uniform<\/span>/);
  assert.match(html, /<span class="meta">A custom uniform<\/span><span class="sda-chosen">Every style is chosen<\/span><\/div>/);
  assert.doesNotMatch(html, /data-act="pos-da-add-uniform"|id="pos-da-add-style"/);
  desk.tap('pos-da-drop-target', { 'data-index': '3' });
  desk.fields['pos-da-add-style'] = { value: 'ata-mid' };
  desk.tap('pos-da-add-uniform');
  desk.tap('pos-da-drop-target', { 'data-index': '2' });
  desk.tap('pos-da-add-belt');
  desk.tap('pos-da-drop-target', { 'data-index': '3' });
  desk.tap('pos-da-drop-target', { 'data-index': '1' });
  assert.equal(desk.tick('pos-da-who-tiers'), true);
  html = await desk.draw();
  assert.match(html, /id="pos-da-plan-adp"/);
  desk.tick('pos-da-plan-adp');
  desk.tick('pos-da-plan-legacy');
  desk.tick('pos-da-plan-legacy', false);
  desk.fields['pos-da-warn'] = { textContent: 'x', hidden: false };
  desk.type('pos-da-per', '1');
  assert.deepEqual([desk.fields['pos-da-warn'].textContent, desk.fields['pos-da-warn'].hidden], ['', true]);
  desk.type('pos-da-pieces', '1');
  desk.type('pos-da-name', 'Black belt gift');
  desk.type('pos-da-capstyle', 'ata-mid');
  desk.tick('pos-da-email');
  desk.tick('pos-da-active', false);
  html = await desk.draw();
  assert.match(html, /<span id="pos-da-words">Free up to the price of a standard ATA Middleweight uniform\. Only Combat Weapon Dragon in Youth and a custom ATA Middleweight uniform\. Only students on ADP\. Once per student\. Only owners and discount managers may use it\.<\/span>/);
  assert.match(html, /id="pos-da-warn" role="status" hidden>/);
  desk.tap('pos-da-save');
  await desk.draw();
  assert.deepEqual(desk.posts()[0].body, {
    locationId: 'waunakee', name: 'Black belt gift', code: '', kind: 'comp', percent: null, amountCents: null, amountPer: null, capCents: null, capStyle: 'ata-mid',
    appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'tiers', planGroups: ['adp'], memberId: null, perMemberLimit: 1, totalLimit: null, piecesPerUse: 1,
    startsOn: null, endsOn: null, applyRoles: [], reasonRequired: false, emailFamily: true, active: false,
    targets: [{ target: 'variant', category: null, productGroup: null, itemId: WEAPON, variant: 'Youth', customProduct: null, customStyle: null },
      { target: 'custom', category: null, productGroup: null, itemId: null, variant: null, customProduct: 'uniform', customStyle: 'ata-mid' }],
  });
});

test('dollars off goes as whole cents, with a category, a product group, and a side of the business', async () => {
  const desk = await adding();
  assert.equal(desk.tick('pos-da-kind-amount'), true);
  assert.equal(desk.tick('pos-da-covers-chosen'), true);
  let html = await desk.draw();
  assert.match(html, /<span id="pos-da-words">No dollar amount is typed yet\. Covers nothing now\./);
  assert.match(html, /id="pos-da-add-category"><option value="Apparel">Apparel<\/option><option value="Weapons">Weapons<\/option>/);
  desk.fields['pos-da-add-category'] = { value: 'Apparel' };
  desk.tap('pos-da-add-category');
  desk.fields['pos-da-add-group'] = { value: 'Dragon' };
  desk.tap('pos-da-add-group');
  // A category and a group that are on the list cannot be picked a second time.
  html = await desk.draw();
  assert.match(html, /id="pos-da-add-category"><option value="Apparel" disabled>Apparel, chosen<\/option><option value="Weapons">Weapons<\/option>/);
  // The one group there is has been chosen, so nothing is left to pick there.
  assert.match(html, /<span class="meta">A product group<\/span><span class="sda-chosen">Every group is chosen<\/span><\/div>/);
  assert.doesNotMatch(html, /data-act="pos-da-add-group"/);
  assert.match(html, /<li><span>The category Apparel<\/span>[\s\S]*<li><span>The product Dragon<\/span>/);
  desk.tick('pos-da-school-verona');
  assert.equal(desk.tick('pos-da-brand-both'), true);
  html = await desk.draw();
  assert.match(html, /id="pos-da-school-goninjaW"/);
  // Under the form: which side and which schools, before it is saved.
  assert.match(html, /<span class="meta">Where<\/span><span id="pos-da-where">Only Verona\.<\/span>/);
  desk.tick('pos-da-school-goninjaW');
  // A school of the other side comes off when the side changes.
  assert.equal(desk.tick('pos-da-brand-goninja'), true);
  html = await desk.draw();
  assert.doesNotMatch(html, /pos-da-school-verona/);
  desk.type('pos-da-name', 'Five off');
  desk.type('pos-da-amount', '1,250.5');
  desk.tick('pos-da-each-sale');
  desk.type('pos-da-total', '100');
  desk.type('pos-da-pieces', 'two');
  desk.tick('pos-da-who-members');
  html = await desk.draw();
  assert.match(html, /<span id="pos-da-words">\$1250\.50 off the sale\. Only the category Apparel and the product Dragon\. Only for members\. 100 times in all\. Only owners and discount managers may use it\.<\/span>/);
  desk.tap('pos-da-save');
  await desk.draw();
  const body = desk.posts()[0].body;
  assert.deepEqual([body.kind, body.amountCents, body.amountPer, body.percent, body.capCents, body.brand, body.locationIds, body.audience, body.totalLimit], ['amount', 125050, 'sale', null, null, 'goninja', ['goninjaW'], 'members', 100]);
  // What is not a whole number goes as typed, so the server says what is wrong with it.
  assert.equal(body.piecesPerUse, 'two');
  assert.deepEqual(body.targets.map((target: Row) => [target.target, target.category, target.productGroup]), [['category', 'Apparel', null], ['group', null, 'Dragon']]);
});

test('an amount that cannot be read is never sent, and never saved as no limit', async () => {
  const desk = await adding();
  desk.tick('pos-da-kind-amount');
  desk.type('pos-da-amount', 'five');
  desk.tap('pos-da-save');
  assert.match(await desk.draw(), /role="alert">Type how many dollars to take off, like 5 or 5\.50\. Nothing was saved\.</);
  desk.tick('pos-da-kind-percent');
  desk.type('pos-da-percent', '10');
  desk.type('pos-da-cap', '4.999');
  desk.tap('pos-da-save');
  const html = await desk.draw();
  assert.match(html, /role="alert">Type the most to take off one piece in dollars, like 45 or 45\.50\. Nothing was saved\.</);
  // What was typed is still in the boxes.
  assert.match(html, /id="pos-da-cap" value="4\.999"/);
  assert.equal(desk.posts().length, 0);
});

test('the server\'s no is shown in its own words and the form keeps what was typed', async () => {
  let said: unknown = { ok: false, status: 409, body: { error: { code: 'code_taken', message: 'Another discount already uses that code. Choose another code. Nothing was saved.' } } };
  const desk = await adding({ answer: call => (call.method === 'POST' ? said : null) });
  desk.type('pos-da-name', 'Team <b>night');
  desk.type('pos-da-percent', '10');
  desk.tap('pos-da-save');
  let html = await desk.draw();
  assert.match(html, /role="alert">Another discount already uses that code\. Choose another code\. Nothing was saved\.</);
  assert.match(html, /id="pos-da-name" value="Team &lt;b&gt;night"/);
  assert.match(html, /data-act="pos-da-save">Save</);
  assert.deepEqual(desk.toasts, []);
  // No answer at all: it may be saved, so the list is read again and nobody is told it failed.
  said = { ok: false, status: 0, body: null, offline: true };
  const asked = desk.gets('discounts?').length;
  desk.tap('pos-da-save');
  html = await desk.draw();
  assert.match(html, /The connection dropped, so it may or may not be saved\. Look for it in the list below before you save again\./);
  assert.equal(desk.gets('discounts?').length, asked + 1);
  assert.match(html, /sda-form/);
  desk.tap('pos-da-cancel');
  assert.doesNotMatch(await desk.draw(), /sda-form/);
});

test('changing a discount sends every field back as it was, and the two ADP ones stay free', async () => {
  const desk = boot({ freeEmailOn: true });
  await desk.draw();
  desk.tap('pos-da-edit', { 'data-id': NIGHT_RULE });
  let html = await desk.draw();
  assert.match(html, /<h3>Change this discount<\/h3>/);
  assert.match(html, /id="pos-da-name" value="Team &lt;i&gt;night"/);
  assert.match(html, /id="pos-da-kind-percent" checked>/);
  assert.match(html, /id="pos-da-percent" value="10"/);
  assert.match(html, /id="pos-da-school-waunakee" checked>/);
  assert.match(html, /id="pos-da-role-front_desk" checked>/);
  // While a form is open the other discounts cannot be tapped away from it.
  assert.match(html, /data-act="pos-da-edit" data-id="[^"]+" disabled>/);
  desk.tap('pos-da-edit', { 'data-id': ADP_RULE });
  desk.tap('pos-da-toggle', { 'data-id': ADP_RULE });
  assert.match(await desk.draw(), /value="Team &lt;i&gt;night"/);
  desk.type('pos-da-percent', '12');
  desk.tap('pos-da-save');
  await desk.draw();
  const before = NIGHT();
  assert.deepEqual(desk.posts().map(call => call.body), [{
    id: NIGHT_RULE, locationId: 'waunakee', name: before.name, code: 'TEAM10', kind: 'percent', percent: 12, amountCents: null, amountPer: null, capCents: null, capStyle: null,
    appliesTo: 'all', brand: 'lvlup', locationIds: ['waunakee', 'deforest'], audience: 'anyone', planGroups: [], memberId: null, perMemberLimit: null, totalLimit: null, piecesPerUse: null,
    startsOn: null, endsOn: null, applyRoles: ['front_desk'], reasonRequired: false, emailFamily: false, active: false, targets: [],
  }]);
  desk.tap('pos-da-edit', { 'data-id': ADP_RULE });
  html = await desk.draw();
  assert.match(html, /The automatic ADP orders use this one\. It stays a free item\. It never emails the family\. The welcome email covers it\./);
  // The free email switch is on here, and the tick is still not offered for this one.
  assert.doesNotMatch(html, /pos-da-email/);
  assert.equal(html.match(/name="pos-da-kind" id="pos-da-kind-[a-z]+"( checked)? disabled>/g)?.length, 3);
  // Even a box that says otherwise is not believed.
  desk.tick('pos-da-kind-percent');
  desk.tap('pos-da-save');
  await desk.draw();
  const sent = desk.posts()[1].body;
  assert.deepEqual([sent.id, sent.kind, sent.appliesTo, sent.perMemberLimit, sent.piecesPerUse, sent.planGroups, sent.emailFamily], [ADP_RULE, 'comp', 'chosen', 1, 1, ['adp', 'tigers'], false]);
  assert.deepEqual(sent.targets, [{ target: 'variant', category: null, productGroup: null, itemId: WEAPON, variant: 'Youth', customProduct: null, customStyle: null }]);
});

test('Turn off and Turn on change nothing else about a discount', async () => {
  const desk = boot();
  await desk.draw();
  desk.tap('pos-da-toggle', { 'data-id': ADP_RULE });
  desk.tap('pos-da-toggle', { 'data-id': NIGHT_RULE });
  let html = await desk.draw();
  assert.equal(desk.posts().length, 1);
  const rule = savedRule();
  assert.deepEqual(desk.posts()[0].body, {
    id: ADP_RULE, locationId: 'waunakee', name: rule.name, code: '', kind: 'comp', percent: null, amountCents: null, amountPer: null, capCents: null, capStyle: null,
    appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'tiers', planGroups: ['adp', 'tigers'], memberId: null, perMemberLimit: 1, totalLimit: null, piecesPerUse: 1,
    startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'], reasonRequired: false, emailFamily: false, active: false,
    targets: [{ target: 'variant', category: null, productGroup: null, itemId: WEAPON, variant: 'Youth', customProduct: null, customStyle: null }],
  });
  assert.deepEqual(desk.toasts, ['ADP free combat weapon is off. Staff cannot use it now.']);
  assert.match(html, /<strong>ADP free combat weapon<\/strong> <span class="badge">Off<\/span>/);
  desk.tap('pos-da-toggle', { 'data-id': NIGHT_RULE });
  html = await desk.draw();
  assert.deepEqual([desk.posts()[1].body.id, desk.posts()[1].body.active, desk.posts()[1].body.locationIds], [NIGHT_RULE, true, ['waunakee', 'deforest']]);
  assert.equal(desk.toasts[1], 'Team <i>night is on.');
  const refused = boot({ answer: call => (call.method === 'POST' ? { ok: false, status: 403, body: { error: { code: 'forbidden', message: 'Only an owner or a discount manager can set up discounts. Nothing was saved.' } } } : null) });
  await refused.draw();
  refused.tap('pos-da-toggle', { 'data-id': ADP_RULE });
  assert.match(await refused.draw(), /<strong>ADP free combat weapon<\/strong> <span class="badge ok">On<\/span>/);
  assert.deepEqual(refused.toasts, ['Only an owner or a discount manager can set up discounts. Nothing was saved.']);
});

test('a discount for one student is found by name and sent by id', async () => {
  const desk = await adding();
  assert.equal(desk.tick('pos-da-who-one_member'), true);
  assert.equal(desk.type('pos-da-member-q', 'ril'), true);
  let html = await desk.draw();
  assert.match(html, /data-act="pos-da-member" data-id="[^"]+"><strong>Riley Sample<\/strong><span class="meta">Waunakee<\/span>/);
  desk.tap('pos-da-member', { 'data-id': RILEY });
  html = await desk.draw();
  assert.match(html, /<strong>Riley Sample<\/strong> <button type="button" class="textbtn" data-act="pos-da-member-clear">Choose another student</);
  assert.match(html, /Only for Riley Sample\./);
  desk.type('pos-da-name', 'Tournament prize');
  desk.type('pos-da-percent', '50');
  desk.tap('pos-da-save');
  await desk.draw();
  assert.deepEqual([desk.posts()[0].body.audience, desk.posts()[0].body.memberId], ['one_member', RILEY]);
  // The desk's own search, with a parent's name, is used when the page lends it.
  const lent = await adding({ findPeople: true });
  lent.tick('pos-da-who-one_member');
  lent.type('pos-da-member-q', 'AVERY');
  html = await lent.draw();
  assert.match(html, /<strong>Avery O&lt;b&gt;ther<\/strong><span class="meta">Parent Jordan<\/span>/);
  lent.type('pos-da-member-q', 'zzz');
  assert.match(await lent.draw(), /No student matches\./);
});

test('a student is marked as given, and Still owed asks before it takes a mark off', async () => {
  const desk = boot({ hand: true });
  await desk.draw();
  desk.tap('pos-da-marks', { 'data-id': ADP_RULE });
  let html = await desk.draw();
  assert.deepEqual(desk.gets('/marks'), ['/v1/pro-shop/discounts/marks?ruleId=' + ADP_RULE]);
  assert.match(html, /<h4>Students marked as already given<\/h4>/);
  assert.match(html, /A marked student counts as having had ADP free combat weapon\. The register does not offer it to them again\. Still owed takes the mark off\.<\/p>/);
  assert.match(html, /<strong>Avery O&lt;b&gt;ther<\/strong><small>Verona · Given before the CRM kept track\. · Dec 20, 2026/);
  desk.tap('pos-da-mark-owed', { 'data-id': AVERY });
  html = await desk.draw();
  assert.match(html, /Avery O&lt;b&gt;ther can get it one more time\. Take the mark off\?/);
  assert.equal(desk.posts().length, 0);
  desk.tap('pos-da-mark-keep');
  assert.doesNotMatch(await desk.draw(), /Take the mark off\?/);
  desk.tap('pos-da-mark-owed', { 'data-id': AVERY });
  desk.tap('pos-da-mark-owed-yes', { 'data-id': AVERY });
  html = await desk.draw();
  assert.deepEqual(desk.posts()[0], { method: 'POST', path: '/v1/pro-shop/discounts/marks', body: { ruleId: ADP_RULE, memberId: AVERY, action: 'remove', note: '' } });
  assert.match(html, /No student is marked\./);
  assert.equal(desk.toasts[0], 'The mark is off. The student is still owed.');
  assert.equal(desk.type('pos-da-mark-q', 'riley'), true);
  html = await desk.draw();
  assert.match(html, /data-act="pos-da-mark-pick" data-id="[^"]+"><strong>Riley Sample/);
  desk.tap('pos-da-mark-pick', { 'data-id': RILEY });
  html = await desk.draw();
  assert.match(html, /Mark <strong>Riley Sample<\/strong> as already given\?/);
  desk.type('pos-da-mark-note', ' Got it at the <b>gala ');
  desk.tap('pos-da-mark-add');
  html = await desk.draw();
  assert.deepEqual(desk.posts()[1].body, { ruleId: ADP_RULE, memberId: RILEY, action: 'add', note: 'Got it at the <b>gala' });
  assert.match(html, /<strong>Riley Sample<\/strong><small>Waunakee · Got it at the &lt;b&gt;gala · Marked by owner@example\.test/);
  assert.equal(desk.toasts[1], 'Marked as given.');
  desk.tap('pos-da-marks', { 'data-id': ADP_RULE });
  assert.doesNotMatch(await desk.draw(), /sda-marks/);
  // A no from the server is shown, and the mark stays as it was.
  const refused = boot({ hand: true, answer: call => (call.method === 'POST' ? { ok: false, status: 404, body: { error: { code: 'member_not_found', message: 'That member is not in this CRM.' } } } : null) });
  await refused.draw();
  refused.tap('pos-da-marks', { 'data-id': ADP_RULE });
  await refused.draw();
  refused.tap('pos-da-mark-owed', { 'data-id': AVERY });
  refused.tap('pos-da-mark-owed-yes', { 'data-id': AVERY });
  html = await refused.draw();
  assert.match(html, /role="alert">That member is not in this CRM\.</);
  assert.match(html, /Avery O&lt;b&gt;ther/);
  assert.deepEqual(refused.toasts, []);
});

test('Still owed is only offered to a login on the list of who may give by hand and take back', async () => {
  // An owner or a discount manager who is not on that list sees the marks and can add one. Still owed is not there.
  for (const role of ['owner', 'manager']) {
    const desk = boot({ role });
    await desk.draw();
    desk.tap('pos-da-marks', { 'data-id': ADP_RULE });
    const html = await desk.draw();
    assert.match(html, /<strong>Avery O&lt;b&gt;ther<\/strong>/, role);
    assert.match(html, /Still owed takes the mark off\. Only a person on the list &quot;Who may give by hand and take back&quot; can say a student is still owed\.<\/p>/, role);
    assert.doesNotMatch(html, /pos-da-mark-owed/, role);
    assert.match(html, /Mark a student as given/, role);
    // A tap that the page does not offer asks nothing and sends nothing.
    desk.tap('pos-da-mark-owed', { 'data-id': AVERY });
    desk.tap('pos-da-mark-owed-yes', { 'data-id': AVERY });
    assert.doesNotMatch(await desk.draw(), /Take the mark off\?/, role);
    assert.equal(desk.posts().length, 0, role);
  }
  // The login was taken off the list while the page was open. The server says no, the page says why, and the button goes.
  let listed = true;
  const late = boot({ hand: true, answer: (call) => {
    if (call.method === 'POST' && call.path.endsWith('/marks')) {
      listed = false;
      return { ok: false, status: 403, body: { error: { code: 'forbidden', message: 'Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory. Nothing was saved.' } } };
    }
    if (call.method === 'GET' && call.path.startsWith('/v1/pro-shop/discounts?') && !listed) {
      return { ok: true, status: 200, body: { on: true, locationId: 'waunakee', role: 'owner', mayManage: true, mayManual: false, mayHand: false, usedUp: [], freeEmailOn: false, rules: [], allRules: [savedRule()], items: ITEMS, categories: [], groups: [], customStyles: STYLES, planGroups: [], schools: SCHOOLS, applyRoles: [], admins: [], givers: [] } };
    }
    return null;
  } });
  await late.draw();
  late.tap('pos-da-marks', { 'data-id': ADP_RULE });
  assert.match(await late.draw(), /data-act="pos-da-mark-owed" data-id=/);
  late.tap('pos-da-mark-owed', { 'data-id': AVERY });
  late.tap('pos-da-mark-owed-yes', { 'data-id': AVERY });
  const after = await late.draw();
  assert.match(after, /role="alert">Only a person on the list &quot;Who may give by hand and take back&quot; can do this\. An owner changes that list on Inventory\. Nothing was saved\.</);
  assert.doesNotMatch(after, /pos-da-mark-owed/);
  assert.match(after, /<strong>Avery O&lt;b&gt;ther<\/strong>/);
  assert.deepEqual(late.toasts, []);
});

test('only an owner sees who else may set up discounts, and taking someone off asks first', async () => {
  const desk = boot();
  let html = await desk.draw();
  // Setting up discounts no longer says it gives by hand or takes back. That is the other list.
  assert.match(html, /<h3>Who else may set up discounts<\/h3><p class="meta">Owners always can\. A person on this list can also make and change discounts, mark students as already given, and see the report\. A new discount can be a free item, so add only people you trust with that\. They sign in with Google with this email\.<\/p>/);
  assert.match(html, /<strong>cat@example\.test<\/strong>/);
  desk.tap('pos-da-admin-add');
  assert.match(await desk.draw(), /role="alert">Type the email the person signs in with\. Nothing was saved\.</);
  desk.fields['pos-da-admin-email'] = { value: ' Lee@Example.test ' };
  desk.tap('pos-da-admin-add');
  html = await desk.draw();
  assert.deepEqual(desk.posts()[0], { method: 'POST', path: '/v1/pro-shop/discounts/admins', body: { email: 'lee@example.test' } });
  assert.match(html, /<strong>lee@example\.test<\/strong>/);
  assert.equal(desk.toasts[0], 'lee@example.test can now set up discounts.');
  desk.tap('pos-da-admin-remove', { 'data-email': 'cat@example.test' });
  html = await desk.draw();
  assert.match(html, /Take cat@example\.test off the list\?/);
  assert.equal(desk.posts().length, 1);
  desk.tap('pos-da-admin-keep');
  assert.doesNotMatch(await desk.draw(), /off the list\?/);
  desk.tap('pos-da-admin-remove', { 'data-email': 'cat@example.test' });
  desk.tap('pos-da-admin-remove-yes', { 'data-email': 'cat@example.test' });
  html = await desk.draw();
  assert.deepEqual(desk.posts()[1].body, { email: 'cat@example.test', remove: true });
  assert.doesNotMatch(html, /cat@example\.test/);
  assert.equal(desk.toasts[1], 'cat@example.test can no longer set up discounts.');
});

test('an owner keeps the short list of who may give by hand and take back, under its own heading', async () => {
  const desk = boot();
  let html = await desk.draw();
  assert.match(html, /<h3>Who may give by hand and take back<\/h3><p class="meta">Only a person on this list can give a discount or a free item with no rule, give a free item again after its limit is used up, say a marked student is still owed, and take a free item back\. Nobody else can\. That includes owners and discount managers\. They sign in with Google with this email\.<\/p><p class="meta">Nobody is on the list\. Until someone is, nobody can do these things\.<\/p>/);
  // It comes after the list of discount managers, with its own box and its own buttons.
  assert.ok(html.indexOf('Who else may set up discounts') < html.indexOf('Who may give by hand and take back'));
  assert.match(html, /id="pos-da-giver-email" type="email"[^>]*><\/label><button type="button" class="big" data-act="pos-da-giver-add" aria-label="Add to the list of who may give by hand and take back">Add to the list<\/button>/);
  // The two lists look alike, so each box and button says which list it is for.
  assert.match(html, /id="pos-da-admin-email" type="email"[^>]*aria-label="Email they sign in with, for who may set up discounts"/);
  assert.match(html, /data-act="pos-da-admin-add" aria-label="Add to the list of who may set up discounts">Add to the list</);
  assert.match(html, /data-act="pos-da-admin-remove" data-email="cat@example\.test" aria-label="Remove cat@example\.test from who may set up discounts">Remove</);
  desk.tap('pos-da-giver-add');
  html = await desk.draw();
  assert.match(html, /role="alert">Type the email the person signs in with\. Nothing was saved\.</);
  assert.equal(desk.posts().length, 0);
  // What is typed in one box is never sent to the other list.
  desk.fields['pos-da-admin-email'] = { value: 'wrong.box@example.test' };
  desk.fields['pos-da-giver-email'] = { value: ' Pat@Example.test ' };
  desk.tap('pos-da-giver-add');
  html = await desk.draw();
  assert.deepEqual(desk.posts(), [{ method: 'POST', path: '/v1/pro-shop/discounts/givers', body: { email: 'pat@example.test' } }]);
  assert.match(html, /<h3>Who may give by hand and take back<\/h3>[\s\S]*<strong>pat@example\.test<\/strong>/);
  assert.doesNotMatch(html, /Until someone is, nobody can/);
  assert.equal(desk.toasts[0], 'pat@example.test can now give by hand and take back.');
  // The other list is as it was.
  assert.equal(html.match(/<strong>cat@example\.test<\/strong>/g)?.length, 1);
  desk.tap('pos-da-giver-remove', { 'data-email': 'pat@example.test' });
  html = await desk.draw();
  assert.match(html, /<span class="sda-ask" role="group" aria-label="Take pat@example\.test off the list of who may give by hand and take back"><span>Take pat@example\.test off the list\?<\/span><button type="button" class="big primary" data-act="pos-da-giver-remove-yes" data-email="pat@example\.test">Yes, take them off<\/button><button type="button" class="big" data-act="pos-da-giver-keep" data-email="pat@example\.test">Keep them<\/button>/);
  assert.equal(desk.posts().length, 1);
  desk.tap('pos-da-giver-keep');
  assert.doesNotMatch(await desk.draw(), /off the list\?/);
  desk.tap('pos-da-giver-remove', { 'data-email': 'pat@example.test' });
  desk.tap('pos-da-giver-remove-yes', { 'data-email': 'pat@example.test' });
  html = await desk.draw();
  assert.deepEqual(desk.posts()[1], { method: 'POST', path: '/v1/pro-shop/discounts/givers', body: { email: 'pat@example.test', remove: true } });
  assert.match(html, /Nobody is on the list\. Until someone is, nobody can do these things\./);
  assert.equal(desk.toasts[1], 'pat@example.test can no longer give by hand or take back.');
  assert.match(html, /<strong>cat@example\.test<\/strong>/);
});

test('on the two lists of people the cursor follows the question, and never goes into a box to type in', async () => {
  const desk = boot();
  const seen: string[] = [];
  const button = (act: string, email = ''): Row => ({ getAttribute: (name: string) => (name === 'data-act' ? act : name === 'data-email' ? email || null : null), focus() { seen.push(act + (email ? ' ' + email : '')); } });
  // Two people on the list of discount managers, so the right row has to be found.
  desk.crm.admins.push({ email: 'pat@example.test', addedBy: 'owner@example.test', addedAt: '2026-12-28T16:00:00.000Z' });
  desk.doc.querySelectorAll = (selector: string) => {
    const act = (/^\[data-act="([a-z-]+)"\]$/.exec(selector) || [])[1];
    return ['cat@example.test', 'pat@example.test'].map(email => button(act, /-(remove|keep)$/.test(act) ? email : ''));
  };
  await desk.draw();
  // Remove asks first. The cursor goes to Keep them, the safe answer, on that person's row.
  desk.tap('pos-da-admin-remove', { 'data-email': 'pat@example.test' });
  assert.deepEqual(seen.splice(0), ['pos-da-admin-keep pat@example.test']);
  // Keep them hands the cursor back to that row's Remove.
  desk.tap('pos-da-admin-keep');
  assert.deepEqual(seen.splice(0), ['pos-da-admin-remove pat@example.test']);
  // Yes takes the row away. The cursor goes to the Add button of the same list, not into the email box.
  desk.tap('pos-da-admin-remove', { 'data-email': 'pat@example.test' });
  seen.splice(0);
  desk.tap('pos-da-admin-remove-yes', { 'data-email': 'pat@example.test' });
  await desk.draw();
  assert.deepEqual(seen.splice(0), ['pos-da-admin-add']);
  // Add with nothing typed: the cursor stays on Add, by the words that say why.
  desk.tap('pos-da-giver-add');
  assert.deepEqual(seen.splice(0), ['pos-da-giver-add']);
  assert.match(await desk.draw(), /role="alert">Type the email the person signs in with\. Nothing was saved\.</);
});

test('the report asks nothing until it is opened, then shows what was given away at retail value', async () => {
  const desk = boot();
  let html = await desk.draw('report');
  assert.match(html, /<details class="card sda sda-report"><summary data-act="pos-da-report">Discounts and free items<\/summary>/);
  assert.equal(desk.gets('/report').length, 0);
  const drawn = desk.state.renders;
  desk.tap('pos-da-report');
  // The page is drawn again once the browser has opened the card, and not before.
  assert.equal(desk.state.renders, drawn);
  await desk.wait();
  assert.equal(desk.state.renders, drawn + 1);
  html = await desk.draw('report');
  assert.deepEqual(desk.gets('/report'), ['/v1/pro-shop/discounts/report?locationId=waunakee&groupBy=rule']);
  assert.match(html, /<details class="card sda sda-report" open>/);
  assert.match(html, /id="pos-da-rep-from" type="date" value="2026-12-01"[\s\S]*id="pos-da-rep-to" type="date" value="2026-12-28"/);
  assert.match(html, /Waunakee only\. Pick another school at the top of the page\./);
  assert.match(html, /Retail value given away<\/span><strong class="tabular">\$49\.00<\/strong><span class="meta">2 uses on 3 items</);
  assert.match(html, /Free items<\/span><strong class="tabular">\$45\.00<\/strong><span class="meta">1 item at retail value</);
  assert.match(html, /Discounts on paid items<\/span><strong class="tabular">\$4\.00<\/strong><span class="meta">On 1 sale line</);
  assert.match(html, /<h3>By discount<\/h3>[\s\S]*<strong>ADP free combat weapon<\/strong><div class="meta">1 use · 1 item · 1 free<\/div><\/span><strong class="tabular">\$45\.00<\/strong>[\s\S]*<strong>Given by hand<\/strong><div class="meta">1 use · 2 items</);
  assert.match(html, /<strong>Riley &lt;b&gt;Sample · Combat Weapon Dragon · Youth<\/strong><strong class="tabular">\$45\.00 off<\/strong>/);
  assert.match(html, /Dec 28, 2026 · Waunakee · ADP free combat weapon · By desk@example\.test<\/div><div class="meta">Free\. Retail value \$45\.00\. On Orders: Needs ordering\./);
  assert.match(html, /<strong>Walk-in · Team &lt;b&gt;Tee · M × 2<\/strong><strong class="tabular">\$4\.00 off<\/strong>/);
  assert.match(html, /Retail \$40\.00\. Paid \$36\.00 before tax\. Given past the limit\.<\/div><div class="meta">Reason: Torn &lt;i&gt;seam</);
  assert.doesNotMatch(html, /<b>|<i>/);
  // The filters learn the discounts and the staff from the answers.
  assert.match(html, /id="pos-da-rep-rule"><option value="" selected>Every discount<\/option><option value="hand">Given by hand<\/option>/);
  assert.match(html, new RegExp(`<option value="${ADP_RULE}">ADP free combat weapon</option>`));
  assert.match(html, /id="pos-da-rep-staff"><option value="" selected>Everyone<\/option><option value="cat@example\.test">cat@example\.test<\/option><option value="desk@example\.test">/);
  // The same question is not asked twice in a minute.
  await desk.draw('report');
  assert.equal(desk.gets('/report').length, 1);
  // A finished sale or a take back makes it ask again, and the old numbers stay on screen meanwhile.
  desk.page.changed();
  desk.page.report(desk.ctx);
  assert.match(desk.page.report(desk.ctx), /\$49\.00[\s\S]*Checking for new ones|Checking for new ones[\s\S]*\$49\.00/);
  await desk.draw('report');
  assert.equal(desk.gets('/report').length, 2);
  desk.tap('pos-da-report');
  await desk.wait();
  assert.doesNotMatch(await desk.draw('report'), /<details class="card sda sda-report" open>/);
});

test('the filters go to the server as picked, and a last day before the first is stopped here', async () => {
  const desk = boot({ school: '', schools: ['waunakee', 'verona'], role: 'school_lead' });
  await desk.draw('report');
  desk.tap('pos-da-report');
  let html = await desk.draw('report');
  assert.deepEqual(desk.gets('/report'), ['/v1/pro-shop/discounts/report?groupBy=rule']);
  assert.match(html, /All your schools together\. Pick one school at the top of the page to see it alone\./);
  Object.assign(desk.fields, {
    'pos-da-rep-from': { value: '2026-11-01' }, 'pos-da-rep-to': { value: '2026-11-30' }, 'pos-da-rep-rule': { value: 'hand' }, 'pos-da-rep-staff': { value: 'cat@example.test' },
    'pos-da-rep-group': { value: 'month' }, 'pos-da-rep-free': { checked: true },
  });
  desk.tap('pos-da-rep-search');
  html = await desk.draw('report');
  assert.equal(desk.gets('/report')[1], '/v1/pro-shop/discounts/report?from=2026-11-01&to=2026-11-30&ruleId=hand&staff=cat%40example.test&freeOnly=1&groupBy=month');
  assert.match(html, /<h3>By month<\/h3>[\s\S]*<strong>December 2026<\/strong>/);
  assert.match(html, /id="pos-da-rep-free" checked>/);
  assert.match(html, /<option value="hand" selected>Given by hand/);
  Object.assign(desk.fields, { 'pos-da-rep-from': { value: '2026-12-10' }, 'pos-da-rep-to': { value: '2026-12-01' } });
  desk.tap('pos-da-rep-search');
  await desk.draw('report');
  assert.equal(desk.gets('/report').length, 2);
  assert.equal(desk.toasts[0], 'The last date is before the first date.');
  const boxes: Row = { 'pos-da-rep-from': { value: '2026-11-01' }, 'pos-da-rep-to': { value: '2026-11-30' }, 'pos-da-rep-rule': { value: 'hand' }, 'pos-da-rep-staff': { value: 'cat@example.test' }, 'pos-da-rep-group': { value: 'month' }, 'pos-da-rep-free': { checked: true } };
  Object.assign(desk.fields, boxes);
  desk.tap('pos-da-rep-clear');
  assert.deepEqual([boxes['pos-da-rep-from'].value, boxes['pos-da-rep-rule'].value, boxes['pos-da-rep-group'].value, boxes['pos-da-rep-free'].checked], ['', '', 'rule', false]);
  html = await desk.draw('report');
  assert.match(html, /<h3>By discount<\/h3>/);
  // The staff view groups by email, and a school picked at the top narrows the question.
  desk.state.school = 'verona';
  desk.fields['pos-da-rep-group'] = { value: 'staff' };
  desk.tap('pos-da-rep-search');
  html = await desk.draw('report');
  assert.equal(desk.gets('/report').at(-1), '/v1/pro-shop/discounts/report?locationId=verona&groupBy=staff');
  // Who the login is does not change with the school, so that is not asked again.
  assert.equal(desk.gets('discounts?').length, 1);
  assert.match(html, /<h3>By staff member<\/h3>[\s\S]*<strong>desk@example\.test<\/strong>/);
});

test('a line of the report opens its sale, with what was taken back and what is on Orders', async () => {
  const desk = boot();
  await desk.draw('report');
  desk.tap('pos-da-report');
  let html = await desk.draw('report');
  assert.equal(html.match(/data-act="pos-da-rep-row"/g)?.length, 2);
  desk.tap('pos-da-rep-row', { 'data-key': 'pos-sale-0001' });
  html = await desk.draw('report');
  assert.deepEqual(desk.gets('/sales/'), ['/v1/pro-shop/discounts/sales/pos-sale-0001']);
  assert.match(html, /<strong>Sale number pos-sale-0001<\/strong>/);
  assert.match(html, /Riley &lt;b&gt;Sample · Waunakee · Dec 28, 2026, 3:05 PM · Sold at the register · By desk@example\.test/);
  assert.match(html, /<strong>Combat Weapon Dragon · Youth<\/strong><strong class="tabular">\$45\.00 off<\/strong><\/div><div class="meta">ADP free combat weapon · Free\. Retail value \$45\.00\.<\/div>/);
  assert.match(html, /Reason: Second one, the first &lt;b&gt;broke<\/div><div class="meta">Given past the limit\.<\/div><div class="meta">On Orders: Needs ordering\./);
  assert.match(html, /<div class="sda-use off">[\s\S]*Taken back by cat@example\.test on Dec 28, 2026, 4:00 PM\. Rang up by mistake/);
  assert.match(html, /Retail price<\/span><span class="tabular">\$85\.00[\s\S]*Taken off<\/span><span class="tabular">\$45\.00[\s\S]*Paid before tax<\/span><span class="tabular">\$40\.00[\s\S]*Sales tax<\/span><span class="tabular">\$2\.20[\s\S]*Total paid<\/span><span class="tabular">\$42\.20/);
  // This page only reads a sale. Taking back is on the Sales list, when that page lends the way there.
  assert.doesNotMatch(html, /pos-da-rep-goto/);
  assert.equal(desk.posts().length, 0);
  let went = '';
  desk.ctx.openDiscountSale = (saleKey: string) => { went = saleKey; };
  html = await desk.draw('report');
  assert.match(html, /data-act="pos-da-rep-goto" data-key="pos-sale-0001">Open the sale record</);
  desk.tap('pos-da-rep-goto', { 'data-key': 'pos-sale-0001' });
  assert.equal(went, 'pos-sale-0001');
  desk.tap('pos-da-rep-row', { 'data-key': 'pos-sale-0001' });
  assert.doesNotMatch(await desk.draw('report'), /Sale number/);
  // A sale that cannot be read says so in the server's words.
  const gone = boot({ answer: call => (call.path.includes('/sales/') ? { ok: false, status: 404, body: { error: { code: 'not_found', message: 'That sale was not found.' } } } : null) });
  await gone.draw('report');
  gone.tap('pos-da-report');
  await gone.draw('report');
  gone.tap('pos-da-rep-row', { 'data-key': 'pos-sale-0002' });
  assert.match(await gone.draw('report'), /role="alert">That sale was not found\.</);
});

test('one student can be looked up: what they were given and what they are still owed', async () => {
  const desk = boot();
  await desk.draw('report');
  desk.tap('pos-da-report');
  let html = await desk.draw('report');
  assert.match(html, /<h3>Look up one student<\/h3><p class="meta">See what one student was given, and what they are still owed\./);
  assert.equal(desk.type('pos-da-rep-q', 'riley'), true);
  html = await desk.draw('report');
  assert.match(html, /data-act="pos-da-rep-student" data-id="[^"]+"><strong>Riley Sample/);
  desk.tap('pos-da-rep-student', { 'data-id': RILEY });
  html = await desk.draw('report');
  assert.equal(desk.gets('/report').at(-1), `/v1/pro-shop/discounts/report?locationId=waunakee&groupBy=rule&memberId=${RILEY}`);
  assert.match(html, /<strong>Riley &lt;b&gt;Sample<\/strong> <button type="button" class="textbtn" data-act="pos-da-rep-student-clear">Close</);
  assert.match(html, /<strong>ADP free combat weapon<\/strong> Given\. 1 of 1 used\. Last time Dec 28, 2026\./);
  assert.match(html, /<strong>ADP free custom uniform<\/strong> Still owed\. 0 of 1 used\./);
  assert.match(html, /What they were given, newest first\. Dates and filters above do not narrow this list\./);
  desk.tap('pos-da-rep-student-clear');
  html = await desk.draw('report');
  assert.doesNotMatch(html, /Still owed\./);
  assert.equal(desk.gets('/report').at(-1), '/v1/pro-shop/discounts/report?locationId=waunakee&groupBy=rule');
});

test('the download is made from the server\'s text, and a report that fails can be tried again', async () => {
  const desk = boot();
  await desk.draw('report');
  desk.tap('pos-da-report');
  await desk.draw('report');
  Object.assign(desk.fields, { 'pos-da-rep-free': { checked: true }, 'pos-da-rep-group': { value: 'staff' } });
  desk.tap('pos-da-rep-csv');
  desk.tap('pos-da-rep-csv');
  await desk.draw('report');
  // The file has every line, so it is not grouped and names no student to look up.
  assert.deepEqual(desk.gets('format=csv'), ['/v1/pro-shop/discounts/report?locationId=waunakee&freeOnly=1&format=csv']);
  assert.deepEqual(desk.files, [{ name: 'discounts-and-free-items-2026-12-01-to-2026-12-28.csv', text: '\ufeffDate,School\r\n2026-12-28,Waunakee\r\n' }]);
  assert.equal(desk.toasts[0], 'The file has 1 line. It has students’ names in it, so keep it safe.');
  const old = boot({ noBlob: true });
  await old.draw('report');
  old.tap('pos-da-report');
  await old.draw('report');
  old.tap('pos-da-rep-csv');
  await old.draw('report');
  assert.deepEqual(old.toasts, ['This browser could not make the file.']);
  let fail = true;
  const down = boot({ answer: call => (fail && call.path.includes('/report') ? { ok: false, status: 403, body: { error: { code: 'forbidden', message: 'That school is outside your access.' } } } : null) });
  await down.draw('report');
  down.tap('pos-da-report');
  let html = await down.draw('report');
  assert.match(html, /role="alert">That school is outside your access\. <button type="button" class="textbtn" data-act="pos-da-rep-reload">Try again</);
  fail = false;
  down.tap('pos-da-rep-reload');
  html = await down.draw('report');
  assert.match(html, /Retail value given away/);
  const none = boot({ report: () => ({ rows: [], groups: [], totals: sums({ uses: 0, lines: 0, pieces: 0, retailCents: 0, offCents: 0, freeLines: 0, freePieces: 0, freeCents: 0, partialLines: 0, partialCents: 0 }) }) });
  await none.draw('report');
  none.tap('pos-da-report');
  html = await none.draw('report');
  assert.match(html, /No discount or free item matches\./);
  assert.match(html, /0 uses on 0 items/);
  const many = boot({ report: () => ({ more: true }) });
  await many.draw('report');
  many.tap('pos-da-report');
  assert.match(await many.draw('report'), /Only the newest 500 are listed\. The totals above count all of them\. Narrow the dates to see the rest\./);
});

test('another sign-in starts from nothing, and a renewed sign-in of the same person keeps what was typed', async () => {
  const desk = await adding();
  desk.type('pos-da-name', 'Half done');
  assert.match(await desk.draw(), /value="Half done"/);
  desk.page.reset();
  let html = await desk.draw();
  assert.doesNotMatch(html, /Half done|sda-form|<details class="card sda" open>/);
  assert.equal(desk.gets('discounts?').length, 2);
  // A token of another kind is another person as far as the page can tell.
  desk.state.token = 'next';
  await desk.draw();
  assert.equal(desk.gets('discounts?').length, 3);
  // Google renews the sign-in every hour. The person is the same, so nothing is asked and nothing is lost.
  const signed = (email: string, issued: number) => ['head', Buffer.from(JSON.stringify({ email, iat: issued })).toString('base64url'), 'seal'].join('.');
  desk.state.token = signed('owner@example.test', 1);
  await desk.draw();
  desk.tap('pos-da-open');
  desk.tap('pos-da-new');
  desk.type('pos-da-name', 'Typed before the hour');
  await desk.draw();
  const asked = desk.gets('discounts?').length;
  desk.state.token = signed('owner@example.test', 2);
  html = await desk.draw();
  assert.match(html, /<details class="card sda" open>[\s\S]*value="Typed before the hour"/);
  assert.equal(desk.gets('discounts?').length, asked);
  // Another person on the same iPad sees none of it, also when the page was never told.
  desk.state.token = signed('cat@example.test', 3);
  html = await desk.draw();
  assert.doesNotMatch(html, /Typed before the hour|sda-form|<details class="card sda" open>/);
  assert.equal(desk.gets('discounts?').length, asked + 1);
  // Signed out: nothing is drawn and nothing is asked.
  desk.state.token = '';
  assert.equal(await desk.draw(), '');
  assert.equal(await desk.draw('report'), '');
  assert.equal(desk.gets('discounts?').length, asked + 1);
});

test('the line in words is the server\'s sentence for the same discount', () => {
  const context: Record<string, any> = {};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const base: RuleInWords = {
    kind: 'comp', percent: null, amountCents: null, amountPer: null, capCents: null, capStyleName: null, appliesTo: 'chosen', covers: ['Combat Weapon Dragon in Youth'],
    audience: 'tiers', planGroups: ['adp'], memberName: null, perMemberLimit: 1, totalLimit: null, piecesPerUse: 1, startsOn: null, endsOn: null,
    applyRoles: ['front_desk', 'coach', 'school_lead'], reasonRequired: false,
  };
  const cases: Array<Partial<RuleInWords>> = [
    {}, { capStyleName: 'ATA Middleweight' }, { capCents: 4500, covers: [] }, { covers: ['a custom uniform', 'a custom belt', 'Cap'] },
    { kind: 'percent', percent: 15, appliesTo: 'all', audience: 'anyone', perMemberLimit: null, piecesPerUse: null, applyRoles: [] },
    { kind: 'percent', percent: 99, capCents: 1999, audience: 'members', perMemberLimit: 2, piecesPerUse: 3, totalLimit: 1, reasonRequired: true, applyRoles: ['coach'] },
    { kind: 'amount', amountCents: 500, amountPer: 'sale', audience: 'one_member', memberName: 'Riley Sample', perMemberLimit: 3, totalLimit: 2, startsOn: '2027-01-04', endsOn: '2027-02-28' },
    { kind: 'amount', amountCents: 125050, amountPer: 'piece', audience: 'one_member', perMemberLimit: null, piecesPerUse: 1, totalLimit: 40, startsOn: '2027-03-01', applyRoles: ['school_lead', 'front_desk'] },
    { audience: 'tiers', planGroups: ['adp', 'legacy', 'tigers', 'made-up'], endsOn: '2027-12-31', piecesPerUse: 2, applyRoles: ['coach', 'school_lead'] },
  ];
  for (const over of cases) {
    const rule = { ...base, ...over };
    assert.equal(context.CrmShopDiscountAdmin.words(JSON.parse(JSON.stringify(rule))), ruleWords(rule), JSON.stringify(over));
  }
});

test('every tap and every box is this page\'s own, and the words stay plain', async () => {
  assert.doesNotMatch(SOURCE, /\b(confirm|alert|prompt)\(/);
  assert.doesNotMatch(SOURCE, /(tel|sms):|\(608\)|GymDesk|PROMO_CODES/i);
  // The page never works out a price for a sale and never sends one.
  assert.doesNotMatch(SOURCE, /expectedTotalCents|lineItems|\/v1\/pos\/|free-sale|\/void/);
  const desk = await adding({ freeEmailOn: true, findPeople: true });
  desk.tick('pos-da-kind-comp');
  desk.type('pos-da-item-q', 'e');
  desk.tick('pos-da-who-one_member');
  desk.type('pos-da-member-q', 'sample');
  const pages = [await desk.draw()];
  desk.tap('pos-da-cancel');
  desk.tap('pos-da-marks', { 'data-id': ADP_RULE });
  await desk.draw();
  desk.tap('pos-da-mark-owed', { 'data-id': AVERY });
  desk.tap('pos-da-admin-remove', { 'data-email': 'cat@example.test' });
  pages.push(await desk.draw());
  desk.tap('pos-da-mark-keep');
  desk.type('pos-da-mark-q', 'riley');
  await desk.draw();
  desk.tap('pos-da-mark-pick', { 'data-id': RILEY });
  pages.push(await desk.draw());
  await desk.draw('report');
  desk.tap('pos-da-report');
  await desk.draw('report');
  desk.tap('pos-da-rep-row', { 'data-key': 'pos-sale-0001' });
  desk.tap('pos-da-rep-student', { 'data-id': RILEY });
  pages.push(await desk.draw('report'));
  for (const html of pages) {
    for (const [, act] of html.matchAll(/data-act="([^"]*)"/g)) assert.match(act, /^pos-da-[a-z-]+$/, act);
    for (const [, id] of html.matchAll(/ id="([^"]*)"/g)) assert.match(id, /^pos-da-[A-Za-z_-]+$/, id);
    // Every button says what it does.
    for (const [, label] of html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)) assert.ok(desk.text(label).trim().length > 0, label);
    const said = desk.text(html);
    assert.doesNotMatch(said, / - | – |—|;/, said);
  }
  // Each ask is drawn once with its own ids, so no two boxes share one.
  for (const html of pages) {
    const ids = [...html.matchAll(/ id="([^"]*)"/g)].map(match => match[1]);
    assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  }
  const css = read('../ui/shop-discount-admin.css');
  // White backgrounds only.
  assert.deepEqual([...new Set([...css.matchAll(/background(?:-color)?:\s*([^;}]+)/g)].map(match => match[1].trim()))], ['#fff']);
  for (const name of new Set([...pages.join(' ').matchAll(/class="([^"]*)"/g)].flatMap(match => match[1].split(/\s+/)).filter(one => one.startsWith('sda')))) {
    assert.ok(css.includes('.' + name), 'no style for ' + name);
  }
});

/**
 * The real register page with this file beside it. Until the register page has its own lines for
 * these cards, the lines of the contract are put in here, so the test is about the same mount.
 */
function registerPage(over: { admin: boolean; plain?: boolean; discounts?: Row }) {
  let source = read('../ui/pos-desk.js');
  if (!over.plain && !source.includes('CrmShopDiscountAdmin')) {
    const put = (anchor: string, text: string) => { assert.equal(source.split(anchor).length, 2, 'the register page changed here: ' + anchor); source = source.replace(anchor, text); };
    const mine = (call: string) => `(root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.${call} : '')`;
    put('customPricesHtml(ctx) + picksHtml(ctx) +', `customPricesHtml(ctx) + ${mine('card(ctx)')} + picksHtml(ctx) +`);
    put('return root.CrmSalesDesk.page(ctx, salesShop(ctx));', `return root.CrmSalesDesk.page(ctx, salesShop(ctx)) + ${mine('report(ctx)')};`);
    put("if (!act || act.indexOf('pos-') !== 0) return false;",
      "if (!act || act.indexOf('pos-') !== 0) return false;\n    if (act.indexOf('pos-da-') === 0) return root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.handle(act, el, ctx) : false;");
    put("if (view === 'sales' && root.CrmSalesDesk && event && event.target) return root.CrmSalesDesk.onInput(event.target);",
      "if (id.indexOf('pos-da-') === 0) return root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.onInput(event.target) : false;\n    if (view === 'sales' && root.CrmSalesDesk && event && event.target) return root.CrmSalesDesk.onInput(event.target);");
  }
  const fields: Record<string, any> = {};
  const asked: string[] = [];
  const context: Record<string, any> = {
    CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise, atob, setTimeout: (fn: () => void) => { Promise.resolve().then(fn); return 0; }, clearTimeout() {}, JSON, URLSearchParams,
    document: { getElementById: (id: string) => fields[id] || null, querySelector: () => null, querySelectorAll: () => [], activeElement: null, getElementsByClassName: () => [], addEventListener() {} },
    scrollTo() {},
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  for (const file of ['shop-groups.js', 'sales-desk.js']) vm.runInContext(read('../ui/' + file), context, { filename: file });
  if (over.admin) vm.runInContext(SOURCE, context, { filename: 'shop-discount-admin.js' });
  vm.runInContext(source, context, { filename: 'pos-desk.js' });
  const desk = context.CrmPosDesk;
  let renders = 0;
  const ok = (body: Row) => Promise.resolve({ ok: true, status: 200, body });
  const ctx: Row = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => PEOPLE, school: (id: string) => ({ name: id }), schoolId: () => 'waunakee', live: true, token: () => 'token', render() { renders += 1; }, toast() {},
    api(path: string, opts?: { method?: string }) {
      asked.push((opts?.method || 'GET') + ' ' + path);
      if (path === '/v1/shop/inventory') return ok({ items: [{ id: CAP, sku: 'sku-1', name: 'Cap', brand: 'lvlup', category: 'Apparel', priceCents: 1000, lowStockAt: 1, active: true, productGroup: null, variants: [], stockQty: 5, locations: [{ locationId: 'waunakee', qty: 5 }] }], schools: ['waunakee'] });
      if (path === '/v1/shop/promos') return ok({ promos: [] });
      if (path.startsWith('/v1/pos/categories')) return ok({ categories: [], taxRateMilli: 5500 });
      if (path.startsWith('/v1/pro-shop/discounts?')) return ok(over.discounts || { on: false });
      if (path.startsWith('/v1/pro-shop/discounts/report')) return ok({ on: true, from: '2026-12-01', to: '2026-12-28', locationId: 'waunakee', groupBy: 'rule', freeOnly: false, schools: [], totals: sums(), groups: [], rows: [use()], more: false });
      return Promise.resolve({ ok: false, status: 404, body: {} });
    },
  };
  const wait = async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); };
  const node = (attrs: Row) => ({ getAttribute: (name: string) => attrs[name] ?? null });
  return {
    desk, asked, fields, renders: () => renders,
    tap: (act: string, attrs: Row = {}) => desk.handle(act, node(attrs), ctx),
    input: (id: string, value: string) => { fields[id] = { id, value, getAttribute: () => null }; return desk.onInput({ target: fields[id] }); },
    async show(tab: string): Promise<string> {
      desk.handle('pos-tab', node({ 'data-tab': tab }), ctx);
      for (let round = 0; round < 3; round += 1) { desk.page(ctx); await wait(); }
      const html = desk.page(ctx);
      for (const id of Object.keys(fields)) delete fields[id];
      return html;
    },
  };
}

test('with the switch off the real Inventory and Sales pages are drawn exactly as without this file', async () => {
  const pages: Record<string, string[]> = {};
  const looks: Record<string, ReturnType<typeof registerPage>> = {
    today: registerPage({ admin: false, plain: true }), mounted: registerPage({ admin: false }), off: registerPage({ admin: true }),
    frontDesk: registerPage({ admin: true, discounts: { on: true, locationId: 'waunakee', role: 'front_desk', mayManage: false, mayManual: false, freeEmailOn: false, rules: [] } }),
  };
  for (const [name, look] of Object.entries(looks)) pages[name] = [await look.show('inventory'), await look.show('sales'), await look.show('register')];
  assert.match(pages.today[0], /Custom uniform and belt prices|pos-inventory/);
  for (const name of ['mounted', 'off', 'frontDesk']) assert.deepEqual(pages[name], pages.today, name);
  // Off costs at most one question, a read, and the page is not drawn one more time because of it.
  const mine = (look: ReturnType<typeof registerPage>) => look.asked.filter(path => path.includes('/v1/pro-shop/discounts'));
  const before = { asked: looks.today.asked.length, mine: mine(looks.today).length };
  assert.ok(looks.off.asked.length <= before.asked + 1, looks.off.asked.join());
  assert.deepEqual(looks.off.asked.filter(path => !looks.today.asked.includes(path)).filter(path => path !== 'GET /v1/pro-shop/discounts?locationId=waunakee'), []);
  assert.equal(looks.off.renders(), looks.today.renders());
  assert.equal(looks.mounted.asked.join(), looks.today.asked.join());
  // A tap or a box with this page's prefix does nothing when the file is not there, or the switch is off.
  for (const look of [looks.mounted, looks.off]) {
    look.tap('pos-da-new');
    look.tap('pos-da-report');
    assert.equal(look.input('pos-da-name', 'x'), false);
    assert.deepEqual([await look.show('inventory'), await look.show('sales'), await look.show('register')], pages.today);
  }
  // Nothing more was asked about discounts after the answer was off, and nothing was written.
  assert.ok(mine(looks.off).length <= before.mine + 1, mine(looks.off).join());
  assert.deepEqual(looks.off.asked.filter(path => path.startsWith('POST')), looks.today.asked.filter(path => path.startsWith('POST')));
});

test('with the switch on the register page shows both cards and passes them their taps and typing', async () => {
  const body = {
    on: true, locationId: 'waunakee', role: 'owner', mayManage: true, mayManual: true, freeEmailOn: false, rules: [], allRules: [savedRule()], items: ITEMS, categories: ['Apparel'], groups: [],
    customStyles: STYLES, planGroups: [{ code: 'adp', name: 'ADP' }], schools: SCHOOLS, applyRoles: [], admins: [],
  };
  const look = registerPage({ admin: true, discounts: body });
  let html = await look.show('inventory');
  assert.equal(html.match(/<summary data-act="pos-da-open">Discounts and free items<\/summary>/g)?.length, 1);
  assert.doesNotMatch(await look.show('register'), /pos-da-/);
  await look.show('inventory');
  assert.equal(look.tap('pos-da-open'), true);
  assert.equal(look.tap('pos-da-new'), true);
  html = await look.show('inventory');
  assert.match(html, /<details class="card sda" open>[\s\S]*<h3>Add a discount<\/h3>/);
  // Typing a name does not draw the page again. A choice that shows other boxes does.
  assert.equal(look.input('pos-da-name', 'Team night'), false);
  look.fields['pos-da-kind-comp'] = { id: 'pos-da-kind-comp', checked: true, getAttribute: () => null };
  assert.equal(look.desk.onInput({ target: look.fields['pos-da-kind-comp'] }), true);
  assert.match(await look.show('inventory'), /value="Team night"[\s\S]*A free item names its products/);
  // On Sales the report's boxes reach this page, not the Sales list.
  html = await look.show('sales');
  assert.equal(html.match(/<summary data-act="pos-da-report">Discounts and free items<\/summary>/g)?.length, 1);
  assert.equal(look.asked.filter(path => path.includes('/report')).length, 0);
  assert.equal(look.tap('pos-da-report'), true);
  html = await look.show('sales');
  assert.match(html, /Retail value given away/);
  assert.equal(look.input('pos-da-rep-q', 'ril'), true);
  assert.match(await look.show('sales'), /data-act="pos-da-rep-student"/);
  assert.equal(look.asked.filter(path => path.startsWith('POST')).length, 0);
});
