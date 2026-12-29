/**
 * Pro Shop discounts, the math alone: every kind, both caps, rounding, a shared amount with a share
 * of 0, one discount per line, and the two worked examples of the plan. No database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_MAY_HAVE_PAID } from '../src/earlier-charge.ts';
import { CLAIM_MAY_HAVE_PAID, covers, discountRole, ruleProblem, standardUniformCents, type Rule, type Thing } from '../src/shop-discount-store.ts';
import { cleanReason, discountedTotals, lineOff, manualPick, matchPaidUses, offsFor, readAsks, ruleWords, stockNotNamed, type Picked } from '../src/shop-discounts.ts';

const free: Picked = { key: 'free', kind: 'comp' };
const refused = (fn: () => unknown, words: RegExp) => assert.throws(fn, (err: any) => err.code === 'bad_discount' && err.status === 400 && words.test(err.message) && /Nothing was charged\.$/.test(err.message));

test('a free item takes the whole price, or the cap for each piece', () => {
  assert.equal(lineOff(free, 4500, 1), 4500);
  assert.equal(lineOff(free, 4500, 3), 13500);
  // The free uniform covers the standard uniform. The family pays the rest of a pricier one.
  assert.equal(lineOff({ ...free, capCents: 19900 }, 24900, 1), 19900);
  assert.equal(lineOff({ ...free, capCents: 19900 }, 24900, 2), 39800);
  assert.equal(lineOff({ ...free, capCents: 19900 }, 15000, 1), 15000);
  assert.equal(lineOff({ ...free, capCents: 0 }, 15000, 1), 0);
  assert.equal(lineOff(free, 0, 2), 0);
});

test('a percent rounds down, and a cap is for each piece', () => {
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 15 }, 3999, 1), 599);
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 10 }, 999, 3), 299);
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 50, capCents: 1000 }, 5000, 2), 2000);
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 50, capCents: 1000 }, 1500, 2), 1500);
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 1 }, 50, 1), 0);
  assert.equal(lineOff({ key: 'p', kind: 'percent', percent: 150 }, 1000, 1), 1000);
});

test('dollars off each piece never go past the price of one', () => {
  assert.equal(lineOff({ key: 'a', kind: 'amount', amountCents: 500, per: 'piece' }, 2500, 3), 1500);
  assert.equal(lineOff({ key: 'a', kind: 'amount', amountCents: 500, per: 'piece' }, 300, 3), 900);
  assert.equal(lineOff({ key: 'a', kind: 'amount', amountCents: 500, per: 'line' }, 300, 3), 500);
  assert.equal(lineOff({ key: 'a', kind: 'amount', amountCents: 5000, per: 'line' }, 300, 3), 900);
});

test('dollars off the sale come off once, shared so the parts add up, and a small line can get 0', () => {
  const sale: Picked = { key: 'ten', kind: 'amount', amountCents: 1000, per: 'sale' };
  const lines = [{ unitCents: 2500, qty: 1 }, { unitCents: 5, qty: 1 }, { unitCents: 1200, qty: 2 }];
  const offs = offsFor(lines, [sale, sale, sale]);
  assert.deepEqual(offs, [510, 1, 489]);
  assert.equal(offs.reduce((sum, part) => sum + part, 0), 1000);
  // Named on two lines: still once.
  assert.deepEqual(offsFor(lines, [sale, null, sale]), [510, 0, 490]);
  // A share of 0.
  assert.deepEqual(offsFor([{ unitCents: 100000, qty: 1 }, { unitCents: 5, qty: 1 }], [{ ...sale, amountCents: 100 }, { ...sale, amountCents: 100 }]), [100, 0]);
  // Never more than the lines it is on.
  assert.deepEqual(offsFor([{ unitCents: 300, qty: 1 }, { unitCents: 200, qty: 1 }, { unitCents: 9000, qty: 1 }], [sale, sale, null]), [300, 200, 0]);
});

test('one discount per line: each line has its own, and a line with none pays full price', () => {
  const lines = [{ unitCents: 4500, qty: 1 }, { unitCents: 2500, qty: 1 }, { unitCents: 3999, qty: 1 }];
  assert.deepEqual(offsFor(lines, [free, null, { key: 'p', kind: 'percent', percent: 15 }]), [4500, 0, 599]);
  refused(() => readAsks([{ line: 0, ruleId: '00000000-0000-4000-8000-000000000001' }, { line: 0, manual: { kind: 'free' } }], 2), /one discount/);
  refused(() => readAsks([{ line: 0, ruleId: '00000000-0000-4000-8000-000000000001', manual: { kind: 'free' } }], 2), /one discount/);
  refused(() => readAsks([{ line: 2, manual: { kind: 'free' } }], 2), /not in this sale/);
  refused(() => readAsks([{ line: 0 }], 2), /Choose a discount/);
  refused(() => readAsks([{ line: 0, ruleId: 'nope' }], 2), /not on the list/);
  refused(() => readAsks('nope', 2), /could not be read/);
  assert.deepEqual(readAsks(null, 2), []);
  assert.deepEqual(readAsks([{ line: 1, ruleId: '00000000-0000-4000-8000-00000000000A', reason: '  ADP  gift ', priceCents: 1, offCents: 99999 }], 2),
    [{ line: 1, reason: 'ADP gift', ruleId: '00000000-0000-4000-8000-00000000000a' }]);
});

test('the first example: a free weapon and a full price shirt come to $26.38', () => {
  const lines = [{ amountCents: 4500, qty: 1, taxable: true }, { amountCents: 2500, qty: 1, taxable: true }];
  const sale = discountedTotals(lines, offsFor(lines.map(line => ({ unitCents: line.amountCents, qty: line.qty })), [free, null]), 5500);
  assert.deepEqual(sale.lines.map(line => [line.lineTotalCents, line.offCents, line.taxCents, line.feeCents]), [[0, 4500, 0, 0], [2500, 0, 138, 0]]);
  assert.deepEqual([sale.subtotalCents, sale.discountCents, sale.priceCents, sale.taxCents, sale.totalCents, sale.taxRateMilli], [7000, 4500, 2500, 138, 2638, 5500]);
});

test('the second example: 15 percent off a $39.99 hoodie comes to $35.87', () => {
  const lines = [{ amountCents: 3999, qty: 1, taxable: true }];
  const sale = discountedTotals(lines, [lineOff({ key: 'p', kind: 'percent', percent: 15 }, 3999, 1)], 5500);
  assert.deepEqual([sale.discountCents, sale.priceCents, sale.taxCents, sale.totalCents], [599, 3400, 187, 3587]);
});

test('tax is on what is left, a line that is not taxed gets none, and a free sale has no tax and no rate', () => {
  const mixed = discountedTotals([{ amountCents: 2000, qty: 2, taxable: true }, { amountCents: 1000, qty: 1, taxable: false }], [1000, 0], 5500);
  assert.deepEqual([mixed.priceCents, mixed.taxCents, mixed.totalCents], [4000, 165, 4165]);
  assert.deepEqual(mixed.lines.map(line => line.taxCents), [165, 0]);
  const nothing = discountedTotals([{ amountCents: 4500, qty: 1, taxable: true }], [4500], 5500);
  assert.deepEqual([nothing.priceCents, nothing.taxCents, nothing.totalCents, nothing.taxRateMilli], [0, 0, 0, 0]);
  // An amount off can never be more than the line, whatever is passed in.
  assert.equal(discountedTotals([{ amountCents: 100, qty: 1, taxable: true }], [900], 5500).totalCents, 0);
  // The parts always add up to the whole.
  const many = discountedTotals([{ amountCents: 333, qty: 3, taxable: true }, { amountCents: 5, qty: 1, taxable: true }, { amountCents: 1999, qty: 1, taxable: true }], [99, 0, 299], 5500);
  assert.equal(many.lines.reduce((sum, line) => sum + line.taxCents, 0), many.taxCents);
  assert.equal(many.lines.reduce((sum, line) => sum + line.lineTotalCents, 0) + many.taxCents, many.totalCents);
});

test('a discount by hand: percent, dollars off the line, or free, and a reason of 3 to 200 letters', () => {
  assert.deepEqual(manualPick({ kind: 'free' }, 'h'), { key: 'h', kind: 'comp' });
  assert.deepEqual(manualPick({ kind: 'percent', percent: 10 }, 'h'), { key: 'h', kind: 'percent', percent: 10 });
  assert.deepEqual(manualPick({ kind: 'amount', amountCents: 500 }, 'h'), { key: 'h', kind: 'amount', amountCents: 500, per: 'line' });
  refused(() => manualPick({ kind: 'percent', percent: 100 }, 'h'), /1 to 99/);
  refused(() => manualPick({ kind: 'amount', amountCents: 0 }, 'h'), /dollars/);
  refused(() => manualPick({ kind: 'price' as any }, 'h'), /Percent, Dollars, or Free/);
  assert.equal(cleanReason('  Damaged   box '), 'Damaged box');
  assert.equal(cleanReason('no'), '');
  assert.equal(cleanReason('x'.repeat(201)), '');
  // A made-up number that passes the card check, built here so no file holds one in a row.
  assert.equal(cleanReason(`card ${['4111', '1111', '1111', '1111'].join(' ')}`), '');
});

const rule = (over: Partial<Rule> = {}): Rule => ({
  id: '00000000-0000-4000-8000-000000000001', name: 'Team discount', code: null, kind: 'percent', percent: 10, amountCents: null, amountPer: null, capCents: null, capStyle: null,
  appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [], memberId: null, perMemberLimit: null, totalLimit: null, piecesPerUse: null,
  startsOn: null, endsOn: null, applyRoles: ['front_desk'], reasonRequired: false, emailFamily: false, systemKey: null, active: true, createdBy: null, updatedBy: null, updatedAt: null, targets: [], ...over,
});
const target = (over: Record<string, unknown>) => ({ target: 'item', category: null, productGroup: null, itemId: null, variant: null, customProduct: null, customStyle: null, ...over }) as any;
const weapon: Thing = { kind: 'item', id: 'aaaaaaaa-0000-4000-8000-000000000001', sku: 'dragon', name: 'Combat Weapon', category: 'Weapons', group: 'Combat', sizes: ['Youth', 'Adult'], active: true };

test('what a rule covers: a product, one size that the item really has, a category, a custom uniform, and never a gift card', () => {
  assert.equal(covers(rule(), weapon, 'Youth'), false, 'a chosen rule with no target covers nothing');
  assert.equal(covers(rule({ targets: [target({ itemId: weapon.id })] }), weapon, 'Adult'), true);
  const sized = rule({ targets: [target({ target: 'variant', itemId: weapon.id, variant: 'youth' })] });
  assert.equal(covers(sized, weapon, ' YOUTH '), true);
  assert.equal(covers(sized, weapon, 'Adult'), false);
  assert.equal(covers(rule({ targets: [target({ target: 'variant', itemId: weapon.id, variant: 'XL' })] }), weapon, 'XL'), false, 'a size the item does not have');
  const byCategory = rule({ targets: [target({ target: 'category', category: 'Weapons' }), target({ target: 'group', productGroup: 'Combat' })] });
  assert.equal(covers(byCategory, weapon, ''), true);
  // A free rule that followed a category could be widened by moving one item.
  assert.equal(covers({ ...byCategory, kind: 'comp' }, weapon, ''), false);
  assert.equal(covers(rule({ appliesTo: 'all' }), weapon, ''), true);
  assert.equal(covers(rule({ appliesTo: 'all', kind: 'comp' }), weapon, ''), false);
  const card: Thing = { ...weapon, category: 'Gift Cards' };
  assert.equal(covers(rule({ appliesTo: 'all' }), card, ''), false);
  assert.equal(covers(rule({ targets: [target({ itemId: weapon.id })] }), card, ''), false);
  const uniform: Thing = { kind: 'custom', id: 'bbbbbbbb-0000-4000-8000-000000000001', product: 'uniform', style: 'ata-mid', name: 'Custom uniform', variant: '4' };
  assert.equal(covers(rule({ targets: [target({ target: 'custom', customProduct: 'uniform' })] }), uniform, '4'), true);
  assert.equal(covers(rule({ targets: [target({ target: 'custom', customProduct: 'uniform', customStyle: 'flying' })] }), uniform, '4'), false);
  assert.equal(covers(rule({ targets: [target({ target: 'custom', customProduct: 'belt' })] }), uniform, '4'), false);
  assert.equal(covers(rule({ targets: [target({ itemId: weapon.id })] }), uniform, '4'), false);
});

test('a rule is for its days, its schools, and the logins it lists', () => {
  const at = { locationId: 'waunakee', on: '2027-01-10', role: 'front_desk' as const };
  assert.equal(ruleProblem(rule(), at), null);
  assert.match(ruleProblem(rule({ active: false }), at)!, /turned off/);
  assert.match(ruleProblem(rule({ startsOn: '2027-01-11' }), at)!, /starts on January 11/);
  assert.match(ruleProblem(rule({ endsOn: '2027-01-09' }), at)!, /ended on January 9/);
  assert.equal(ruleProblem(rule({ startsOn: '2027-01-10', endsOn: '2027-01-10' }), at), null);
  assert.match(ruleProblem(rule(), { ...at, locationId: 'goninjaW' })!, /not for this school/);
  assert.equal(ruleProblem(rule({ brand: 'both' }), { ...at, locationId: 'goninjaW' }), null);
  assert.match(ruleProblem(rule({ locationIds: ['verona'] }), at)!, /not for this school/);
  assert.match(ruleProblem(rule(), { ...at, role: 'coach' })!, /not on your login/);
  assert.match(ruleProblem(rule({ applyRoles: [] }), at)!, /not on your login/);
  for (const role of ['owner', 'manager'] as const) assert.equal(ruleProblem(rule({ applyRoles: [] }), { ...at, role }), null);
});

test('how a login reads: a guessed lead is the front desk, ops is a lead, and the list makes a discount manager', () => {
  const actor = (over: Record<string, unknown>) => ({ role: 'staff', email: 'a@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 0, ...over }) as any;
  assert.equal(discountRole(actor({ role: 'admin', locationIds: [], platformRole: 'owner' }), false), 'owner');
  assert.equal(discountRole(actor({ platformRole: 'school_lead' }), false), 'school_lead');
  assert.equal(discountRole(actor({ platformRole: 'school_lead', roleAssumed: true }), false), 'front_desk');
  assert.equal(discountRole(actor({ platformRole: 'ops' }), false), 'school_lead');
  assert.equal(discountRole(actor({ platformRole: 'front_desk' }), false), 'front_desk');
  assert.equal(discountRole(actor({ platformRole: 'coach' }), false), 'coach');
  assert.equal(discountRole(actor({ platformRole: 'front_desk' }), true), 'manager');
  assert.equal(discountRole(actor({ platformRole: 'school_lead', roleAssumed: true }), true), 'manager');
  // An owner login limited to some schools is not an owner here, as for cash.
  assert.equal(discountRole(actor({ role: 'admin', platformRole: 'owner', access: {}, locationIds: ['waunakee'] }), false), 'school_lead');
  assert.equal(discountRole(actor({ role: 'guardian', platformRole: 'family' }), true), null);
  assert.equal(discountRole(actor({ role: 'admin', locationIds: [], platformRole: 'owner', viewAs: { name: 'x' } }), false), null);
});

test('the free uniform goes by the standard price on the price list today', () => {
  const prices = [
    { product: 'uniform', part: 'style', code: 'ata-mid', label: 'ATA Middleweight', detail: '', priceCents: 19900, sizes: ['0', '1'], white: true, active: true },
    { product: 'uniform', part: 'collar', code: 'none', label: 'No collar', detail: '', priceCents: 0, sizes: null, white: false, active: true },
    { product: 'uniform', part: 'lettering', code: 'standard', label: 'Standard', detail: '', priceCents: 0, sizes: null, white: false, active: true },
    { product: 'uniform', part: 'patch', code: 'none', label: 'No patch', detail: '', priceCents: 0, sizes: null, white: false, active: true },
  ] as any[];
  assert.equal(standardUniformCents(prices, 'ata-mid'), 19900);
  prices[0].priceCents = 21500;
  assert.equal(standardUniformCents(prices, 'ata-mid'), 21500);
  assert.equal(standardUniformCents(prices, 'flying'), null);
  prices[0].active = false;
  assert.equal(standardUniformCents(prices, 'ata-mid'), null);
});

test('a rule in words, and the same card claim test as the register', () => {
  const words = ruleWords({
    kind: 'comp', percent: null, amountCents: null, amountPer: null, capCents: null, capStyleName: null, appliesTo: 'chosen', covers: ['Combat Weapon ATA Dragon'],
    audience: 'tiers', planGroups: ['adp'], memberName: null, perMemberLimit: 1, totalLimit: null, piecesPerUse: 1, startsOn: null, endsOn: null, applyRoles: ['front_desk'], reasonRequired: false,
  });
  assert.equal(words, 'Free. Only Combat Weapon ATA Dragon. Only students on ADP. Once per student. Front desk may use it.');
  const other = ruleWords({
    kind: 'percent', percent: 15, amountCents: null, amountPer: null, capCents: 1000, capStyleName: null, appliesTo: 'all', covers: [], audience: 'anyone', planGroups: [], memberName: null,
    perMemberLimit: null, totalLimit: 50, piecesPerUse: 2, startsOn: '2027-02-01', endsOn: '2027-02-28', applyRoles: ['coach', 'front_desk', 'school_lead'], reasonRequired: true,
  });
  assert.equal(other, '15 percent off, at most $10.00 a piece. Every item but gift cards. 50 times in all. 2 pieces each time. From February 1, 2027 to February 28, 2027. Front desk, instructors and school leads may use it. A reason is needed.');
  for (const text of [words, other]) assert.doesNotMatch(text, /[;—–]/);
  assert.equal(CLAIM_MAY_HAVE_PAID, CARD_MAY_HAVE_PAID);
});

test('a paid use is joined to its ledger line by item, count and amount, never by the item alone', () => {
  const tee = (amountCents: number, description = 'Team Tee · M') => ({ refId: 'tee', description, qty: 1, amountCents });
  const use = (paidCents: number, over: Record<string, unknown> = {}) => ({ refId: 'tee', description: 'Team Tee · M', qty: 1, paidCents, ...over });
  // Two lines of the same tee. Only the one that paid less took the discount.
  assert.deepEqual(matchPaidUses([tee(2500), tee(2250)], [use(2250)]), [1]);
  assert.deepEqual(matchPaidUses([tee(2250), tee(2500)], [use(2250)]), [0]);
  // Two discounted lines take one ledger line each.
  assert.deepEqual(matchPaidUses([tee(2250), tee(2250)], [use(2250), use(2250)]), [0, 1]);
  // The same words win. Other words still fit when the item, count and amount do.
  assert.deepEqual(matchPaidUses([tee(2250, 'Team Tee'), tee(2250)], [use(2250)]), [1]);
  assert.deepEqual(matchPaidUses([tee(2250, 'Team Tee')], [use(2250)]), [0]);
  // A SKU is the same in capitals. A free use has no line. Another amount, count or item is no match.
  assert.deepEqual(matchPaidUses([{ refId: 'TEE', description: 'Team Tee · M', qty: 1, amountCents: 2250 }], [use(2250)]), [0]);
  assert.deepEqual(matchPaidUses([tee(2500)], [use(0), use(2250), use(2500, { qty: 2 }), use(2500, { refId: 'hoodie' })]), [-1, -1, -1, -1]);
});

test('every piece in the stock list has to be named by a line of the bill', () => {
  const W = '00000000-0000-4000-8000-0000000000aa';
  const T = '00000000-0000-4000-8000-0000000000bb';
  const Z = '00000000-0000-4000-8000-0000000000cc';
  const N = '00000000-0000-4000-8000-0000000000dd';
  const items = new Map([[W, { sku: 'weapon', priceCents: 4500 }], [T, { sku: 'tee', priceCents: 2500 }], [Z, { sku: 'sticker', priceCents: 0 }], [N, { sku: null, priceCents: 1200 }]]);
  const entry = (itemId: string, qty = 1, variant = '', name = '') => ({ itemId, qty, variant, name });
  const line = (refId: string, qty = 1, over: Record<string, unknown> = {}) => ({ kind: 'item', refId, description: '', qty, ...over });
  // The same cart both ways, with and without the place in the list.
  assert.deepEqual(stockNotNamed([entry(W), entry(T)], [line('weapon', 1, { stockLine: 0 }), line('tee', 1, { stockLine: 1 })], items), []);
  assert.deepEqual(stockNotNamed([entry(W), entry(T)], [line('tee'), line('weapon')], items), []);
  // The id works as well as the SKU.
  assert.deepEqual(stockNotNamed([entry(W)], [line(W.toUpperCase())], items), []);
  // A second weapon and three tees ride along. They are found.
  assert.deepEqual(stockNotNamed([entry(W), entry(T), entry(W), entry(T, 3)], [line('weapon', 1, { stockLine: 0 }), line('tee', 1, { stockLine: 1 })], items), [2, 3]);
  // One line cannot name two entries, and a count has to be the same.
  assert.deepEqual(stockNotNamed([entry(T), entry(T)], [line('tee')], items), [1]);
  assert.deepEqual(stockNotNamed([entry(T, 2)], [line('tee', 1)], items), [0]);
  // A line that points at another item's place is not taken at its word.
  assert.deepEqual(stockNotNamed([entry(W), entry(W)], [line('weapon', 1, { stockLine: 0 }), line('tee', 1, { stockLine: 1 })], items), [1]);
  // An item priced $0.00 needs no line. An item with no SKU is found by its words. A custom order by its id.
  assert.deepEqual(stockNotNamed([entry(T), entry(Z)], [line('tee')], items), []);
  assert.deepEqual(stockNotNamed([entry(N, 1, 'Red', 'Patch')], [{ kind: 'item', refId: '', description: 'Patch · Red', qty: 1 }], items), []);
  assert.deepEqual(stockNotNamed([entry(N, 1, 'Red', 'Patch')], [{ kind: 'item', refId: '', description: 'Other', qty: 1 }], items), [0]);
  const custom = '00000000-0000-4000-8000-0000000000ee';
  assert.deepEqual(stockNotNamed([entry(custom)], [line(custom)], items), []);
  // Another kind of charge names nothing.
  assert.deepEqual(stockNotNamed([entry(T)], [{ kind: 'misc', refId: 'tee', description: '', qty: 1 }], items), [0]);
});
