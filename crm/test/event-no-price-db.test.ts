/**
 * A missing price is not a free event. A paid tournament with a blank price once took a family's
 * sign-up for nothing. A real database, a pretend Authorize.net, invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eventPrices, windowClosed } from '../src/event-open.ts';
import { loadPublicEvent, priceToJoin, tiersForBuyer } from '../src/events-public.ts';
import { listCampWeeks } from '../src/camp-registration.ts';
import { applyRegistrationsImport, loadContext, parseScheduleCsv, planRegistrations } from '../src/registrations-import.ts';
import { call as rawCall, clearMoney, closeDesk, coach, desk, FAMILY, gateway, manager, MEMBER, openDesk, parent, pool, TODAY } from './money-desk.ts';

const FLAGS = { EVENT_REGISTRATION_ENABLED: '1', EVENT_PUBLIC_BOOKING_ENABLED: '1', EVENTS_WRITE_ENABLED: '1' };
const token = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'eyJ0b2tlbiI6Im9uY2UifQ==' };
const inDays = (days: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const NOT_SET = /^Sign-up is not open yet\. The price is not set\./;

async function ask(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try { return await rawCall(who, method, path, body, { env: FLAGS }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
async function addEvent(over: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
  const row: Record<string, unknown> = {
    slug: `spring-open-${++n}`, name: 'Spring Open', brand: 'lvlup', location_id: 'waunakee', event_type: 'tournament', starts_on: inDays(20), registered: 0, published: true, ...over,
  };
  const keys = Object.keys(row);
  return (await pool.query(`insert into events (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id, slug`, Object.values(row))).rows[0];
}
const tier = (eventId: string, amount: number, memberOnly = false, active = true) => pool.query(
  `insert into event_price_tiers (event_id, name, amount_cents, member_only, active) values ($1, $2, $3, $4, $5)`, [eventId, `Option ${amount} ${memberOnly}`, amount, memberOnly, active]);
const offer = (eventId: string, cents: number, ends: string | null) => pool.query(
  `insert into event_offers (event_id, title, ends_at, price_cents, capacity) values ($1, 'Spring Open', $2, $3, 20)`, [eventId, ends, cents]);
const takePayment = () => pool.query(`insert into event_payment_settings (location_id, take_payment_online) values ('waunakee', true)`);
const people = { name: 'Kim Sample', email: 'kim@example.test', child: 'Casey Sample', age: 9 };
const book = (event: { slug: string }, more = {}) => ask('', 'POST', `/v1/public/events/${event.slug}/book`, { ...people, ...more });
const join = (event: { id: string }, more = {}) => ask(parent, 'POST', '/v1/family/event-registrations', { eventId: event.id, memberIds: [MEMBER], ...more });
const shown = async (event: { id: string }) => (await ask(parent, 'GET', '/v1/family/events')).body.events.find((row: any) => row.id === event.id);
const staffRow = async (event: { id: string }) => (await ask(manager, 'GET', '/v1/desk/events')).body.events.find((row: any) => row.id === event.id);
const saved = async (event: { id: string }) => (await pool.query(
  `select (select count(*)::int from event_registrations where event_id = $1) as signups, (select count(*)::int from event_orders where event_id = $1) as orders, (select registered from events where id = $1) as registered`, [event.id])).rows[0];
const NOTHING = { signups: 0, orders: 0, registered: 0 };
const code = (res: { body: any }) => res.body.error?.code ?? null;

before(async () => {
  await openDesk('crm_event_no_price');
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => {
  await clearMoney();
  for (const table of ['event_registrations', 'event_orders', 'event_price_tiers', 'event_offers', 'events', 'leads', 'public_rate_events', 'event_payment_settings']) await pool.query(`delete from ${table}`);
  await pool.query(`update gn_settings set book_weeks_on = false, book_days_on = false, book_nights_on = false`);
});

test('one rule for a blank price', () => {
  const of = (member: number | null, guest: number | null, general: number | null = null, offered: number | null = null) => {
    const prices = eventPrices({ member_price_cents: member, non_member_price_cents: guest, price_cents: general, offer_cents: offered });
    return [prices.member, prices.guest];
  };
  assert.deepEqual(of(null, null), [null, null]);
  assert.deepEqual(of(0, 0), [0, 0]);
  assert.deepEqual(of(null, null, 0), [0, 0], 'a 0 somebody entered for the event is free');
  assert.deepEqual(of(5000, null), [5000, 5000]);
  assert.deepEqual(of(null, 6500), [6500, 6500]);
  assert.deepEqual(of(0, null), [0, null], 'free for members does not make it free for a guest');
  assert.deepEqual(of(null, 0), [null, 0]);
  assert.deepEqual(of(5000, null, 3000), [5000, 5000], 'never less than what the other group pays');
  assert.deepEqual(of(5000, null, 7000), [5000, 7000]);
  assert.deepEqual(of(5000, null, 0), [5000, 5000]);
  assert.deepEqual(of(0, 6500), [0, 6500], 'two prices that are set stay as they are');
  assert.deepEqual(of(null, null, null, 4000), [4000, 4000]);
  assert.deepEqual(of(null, null, null, 0), [null, null], 'the GymDesk load writes 0 on an offer with no price');
});

test('with no price at all nobody can sign up, wait, or pay, and nothing is saved', async () => {
  for (const paying of [false, true]) {
    if (paying) await takePayment();
    for (const over of [{}, { capacity: 1, registered: 0 }]) {
      const event = await addEvent(over);
      for (const res of [
        await book(event), await book(event, { waitlist: true }), await book(event, { children: [{ name: 'Casey Sample', age: 9 }, { name: 'Drew Sample', age: 7 }] }),
        await ask('', 'POST', `/v1/public/events/${event.slug}/quote`, {}),
        await ask('', 'POST', `/v1/public/events/${event.slug}/pay-quote`, {}),
        await ask('', 'POST', `/v1/public/events/${event.slug}/pay`, { ...people, key: `press-of-pay-${++n}-000000`, expectedTotalCents: 0, opaqueData: token }),
        await join(event), await join(event, { waitlist: true }),
        await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: event.id, memberIds: [MEMBER] }),
        await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds: [MEMBER], key: `press-of-pay-${++n}-000000`, expectedTotalCents: 0 }),
      ]) {
        assert.deepEqual([res.status, code(res)], [409, 'price_not_set']);
        assert.match(res.body.error.message, NOT_SET);
      }
      assert.deepEqual(await saved(event), NOTHING);
    }
  }
  assert.equal(gateway.moneySent().length, 0);
  assert.equal(gateway.emails.length, 0);
});

test('the pages and lists get no price and the words to show, never Free', async () => {
  const event = await addEvent();
  const page = (await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event;
  assert.deepEqual([page.memberPriceCents, page.nonMemberPriceCents, page.memberPriceLabel, page.nonMemberPriceLabel, page.priceSet, page.payment.online],
    [null, null, 'Sign-up opens soon', 'Sign-up opens soon', false, false]);
  const row = await shown(event);
  assert.deepEqual([row.memberPriceCents, row.nonMemberPriceCents, row.signupNote, row.payOnline], [null, null, 'Sign-up opens soon', false]);
  const staff = await staffRow(event);
  assert.deepEqual([staff.memberPriceCents, staff.nonMemberPriceCents, staff.noPrice], [null, null, ['member', 'guest']]);
});

test('a 0 somebody entered stays free, on the link and in the member app', async () => {
  const event = await addEvent({ member_price_cents: 0, non_member_price_cents: 0 });
  assert.equal((await ask('', 'GET', `/v1/public/events/${event.slug}`)).body.event.priceSet, true);
  assert.deepEqual([(await shown(event)).signupNote, (await staffRow(event)).noPrice], [null, []]);
  assert.equal((await book(event)).status, 201);
  assert.equal((await join(event)).body.registration.persisted, true);
  assert.deepEqual(await saved(event), { signups: 2, orders: 0, registered: 2 });
});

test('one price set: the other group pays it, and is never let in for free', async () => {
  const members = await addEvent({ member_price_cents: 5000 });
  const guests = await addEvent({ non_member_price_cents: 6500 });
  for (const [event, res, price] of [[members, await book(members), '$50.00'], [guests, await join(guests), '$65.00']] as const) {
    assert.equal(code(res), 'call_school');
    assert.ok(res.body.error.message.includes(price), res.body.error.message);
    assert.deepEqual(await saved(event), NOTHING);
  }
  await takePayment();
  assert.equal((await ask('', 'POST', `/v1/public/events/${members.slug}/pay-quote`, {})).body.quote.subtotalCents, 5000);
  assert.equal((await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: guests.id, memberIds: [MEMBER] })).body.quote.subtotalCents, 6500);
  assert.deepEqual([(await staffRow(members)).nonMemberPriceCents, (await staffRow(members)).pays, (await staffRow(members)).noPrice], [null, { member: 5000, guest: 5000 }, []]);

  const included = await addEvent({ member_price_cents: 0 });
  assert.equal(code(await book(included)), 'price_not_set');
  assert.equal((await join(included)).body.registration.persisted, true);
  assert.deepEqual((await staffRow(included)).noPrice, ['guest']);
  const open = await addEvent({ non_member_price_cents: 0 });
  assert.equal(code(await join(open)), 'price_not_set');
  assert.equal((await book(open)).status, 201);
});

test('a price option or an offer counts as a price, and only for who can use it', async () => {
  const options = await addEvent();
  await tier(options.id, 4000);
  await tier(options.id, 7000);
  for (const res of [await book(options), await join(options)]) assert.match(res.body.error.message, /\$70\.00/);
  assert.equal((await shown(options)).signupNote, null);

  const members = await addEvent();
  await tier(members.id, 0, true);
  assert.equal(code(await book(members)), 'price_not_set', 'a free option for members says nothing about guests');
  const off = await addEvent();
  await tier(off.id, 0, false, false);
  assert.equal(code(await book(off)), 'price_not_set', 'an option that was taken out');

  const offered = await addEvent();
  await offer(offered.id, 4500, inDays(20));
  assert.match((await book(offered)).body.error.message, /\$45\.00/);
  for (const [cents, ends] of [[4500, inDays(-1)], [0, inDays(20)]] as const) {
    const event = await addEvent();
    await offer(event.id, cents, ends);
    for (const res of [await book(event), await join(event)]) assert.equal(code(res), 'price_not_set');
  }
});

test('people who signed up free before keep their spot, and staff can still add somebody by hand', async () => {
  const event = await addEvent({ registered: 1, capacity: 5 });
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, payment_status) values ($1, $2, $3, 'registered', 'free')`, [event.id, MEMBER, FAMILY]);
  assert.equal(code(await join(event)), 'price_not_set');
  assert.deepEqual(await saved(event), { signups: 1, orders: 0, registered: 1 });
  const added = await ask(desk, 'POST', `/v1/events/${event.id}/register`, { guest: { name: 'Casey Sample' } });
  assert.deepEqual([added.status, added.body.persisted, added.body.draft.priceSet, added.body.draft.priceCents, added.body.posLine], [201, true, false, 0, null]);
  const roster = (await ask(desk, 'GET', `/v1/events/${event.id}/roster`)).body;
  assert.deepEqual([roster.roster?.nonMemberPriceCents ?? roster.nonMemberPriceCents, await saved(event)], [null, { signups: 2, orders: 0, registered: 2 }]);
});

test('sign-up days are kept on the link and in the member app, and both days count', async () => {
  assert.equal(windowClosed({ opensOn: TODAY, closesOn: TODAY }, TODAY), null);
  assert.equal(windowClosed({}, TODAY), null);
  await takePayment();
  for (const [days, want, note] of [
    [{ registration_opens_on: inDays(1) }, 'registration_not_open', /^Registration opens /], [{ registration_closes_on: inDays(-1) }, 'registration_closed', /^Registration is closed$/],
  ] as const) {
    for (const price of [0, 5000]) {
      const event = await addEvent({ member_price_cents: price, non_member_price_cents: price, ...days });
      const key = () => `press-of-pay-${++n}-000000`;
      for (const res of [await book(event), await join(event),
        ...(price ? [await ask('', 'POST', `/v1/public/events/${event.slug}/pay`, { ...people, key: key(), expectedTotalCents: 5150, opaqueData: token }),
          await ask(parent, 'POST', '/v1/family/event-checkout/pay', { eventId: event.id, memberIds: [MEMBER], key: key(), expectedTotalCents: 5150, opaqueData: token })] : [])]) {
        assert.deepEqual([res.status, code(res)], [409, want]);
      }
      assert.match((await shown(event)).signupNote, note);
      assert.deepEqual(await saved(event), NOTHING);
      assert.equal((await ask(desk, 'POST', `/v1/events/${event.id}/register`, { guest: { name: 'Casey Sample' } })).status, 201, 'staff still can');
    }
  }
  assert.equal(gateway.moneySent().length, 0);
  const today = await addEvent({ member_price_cents: 0, non_member_price_cents: 0, registration_opens_on: TODAY, registration_closes_on: TODAY });
  assert.deepEqual([(await book(today)).status, (await join(today)).body.registration.persisted], [201, true]);
});

test('staff leave a price blank, take one out, or say it is free on purpose', async () => {
  const form = { name: 'Buddy Open', eventType: 'Tournament', locationId: 'waunakee', startsOn: inDays(30) };
  const made = (await ask(manager, 'POST', '/v1/events/admin', { ...form, memberPriceCents: null, nonMemberPriceCents: null })).body.event;
  const prices = async () => (await pool.query('select price_cents, member_price_cents, non_member_price_cents from events where id = $1', [made.id])).rows[0];
  const BLANK = { price_cents: null, member_price_cents: null, non_member_price_cents: null };
  const FREE = { price_cents: 0, member_price_cents: 0, non_member_price_cents: 0 };
  assert.deepEqual(await prices(), BLANK);
  assert.equal((await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { free: true })).body.free, true);
  assert.deepEqual(await prices(), FREE);
  await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { free: true });
  assert.equal((await pool.query(`select 1 from audit_log where action = 'event_marked_free'`)).rowCount, 1);

  await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { ...form, memberPriceCents: 4000, nonMemberPriceCents: null });
  assert.equal(code(await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { free: true })), 'has_price');
  assert.deepEqual(await prices(), { ...BLANK, member_price_cents: 4000 });
  await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { ...form, memberPriceCents: null, nonMemberPriceCents: null });
  assert.deepEqual(await prices(), BLANK);

  const blank = await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { ...form, tiers: [{ name: 'Early bird', amountCents: null }] });
  assert.deepEqual([code(blank), blank.body.error.message], ['bad_tier_amount', 'Add a price for "Early bird". Enter 0 if it is free.']);
  const verona = await addEvent({ location_id: 'verona' });
  assert.equal(code(await ask(manager, 'PATCH', `/v1/events/admin/${verona.id}`, { free: true })), 'wrong_school');
  assert.equal((await pool.query('select member_price_cents from events where id = $1', [verona.id])).rows[0].member_price_cents, null);
});

test('a blank member price with a 0 for guests, saved in the staff form, does not let members in free', async () => {
  for (const [name, audience] of [['Buddy Open', 'public'], ['Team Open', 'members']]) {
    const form = { name, eventType: 'Tournament', locationId: 'waunakee', startsOn: inDays(30), audience, memberPriceCents: null, nonMemberPriceCents: 0 };
    const made = (await ask(manager, 'POST', '/v1/events/admin', form)).body.event;
    await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { published: true });
    for (const again of [false, true]) {
      if (again) {
        // It was free for everybody, and staff take the member price out.
        await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, { free: true });
        assert.equal((await ask(manager, 'PATCH', `/v1/events/admin/${made.id}`, form)).status, 200);
      }
      assert.deepEqual((await pool.query('select price_cents, member_price_cents, non_member_price_cents from events where id = $1', [made.id])).rows[0],
        { price_cents: null, member_price_cents: null, non_member_price_cents: 0 });
      const row = await staffRow(made);
      assert.deepEqual([row.memberPriceCents, row.pays, row.noPrice], [null, { member: null, guest: 0 }, ['member']], 'the member box stays blank and the note says so');
      assert.equal(code(await join(made)), 'price_not_set', name);
      assert.deepEqual(await saved(made), NOTHING);
    }
  }
  const paid = (await ask(manager, 'POST', '/v1/events/admin', { name: 'Paid Open', eventType: 'Tournament', locationId: 'waunakee', startsOn: inDays(30), memberPriceCents: null, nonMemberPriceCents: 6500 })).body.event;
  assert.deepEqual([paid.priceCents, (await staffRow(paid)).pays], [6500, { member: 6500, guest: 6500 }], 'a real guest price still counts for both');
});

test('the price list for the owner says what the code does, also for price options', async () => {
  const list = readFileSync(new URL('../../docs/crm/event-prices-check.sql', import.meta.url), 'utf8');
  const prices = [null, 0, 5000];
  const options: Array<Array<[number, boolean, boolean]>> = [
    [], [[0, false, true]], [[3000, false, true]], [[0, false, true], [3000, false, true]], [[0, true, true]], [[3000, true, true]],
    [[0, true, true], [4000, false, true]], [[3000, true, true], [0, false, true]], [[0, false, false]],
  ];
  const want = new Map<string, [string, string]>();
  for (const general of prices) for (const member of prices) for (const guest of prices) for (const set of options) {
    const event = await addEvent({ price_cents: general, member_price_cents: member, non_member_price_cents: guest });
    for (const [amount, memberOnly, active] of set) await tier(event.id, amount, memberOnly, active);
    const live = (await loadPublicEvent(pool as any, event.slug))!;
    const says = (buyer: 'member' | 'guest') => {
      const mine = tiersForBuyer(live, buyer).map(one => one.amountCents);
      if (mine.length) return mine.every(one => !one) ? 'free. LOOK' : mine.some(one => !one) ? 'free option. LOOK' : 'price options';
      const cents = priceToJoin(live, buyer);
      return cents == null ? 'BLOCKED' : cents === 0 ? 'free. LOOK' : `$${(cents / 100).toFixed(2)}`;
    };
    if (!member || !guest || set.some(([amount, , active]) => active && !amount)) want.set(event.id, [says('member'), says('guest')]);
  }
  const rows = (await pool.query(list)).rows;
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, [row.opens_for_members, row.opens_for_guests]])), Object.fromEntries(want));

  // The one that was missed: every price is set, and one option costs nothing.
  const missed = await addEvent({ price_cents: 5000, member_price_cents: 5000, non_member_price_cents: 5000 });
  await tier(missed.id, 0);
  const found = (await pool.query(list)).rows.find(row => row.id === missed.id);
  assert.deepEqual([found?.opens_for_members, found?.opens_for_guests], ['free. LOOK', 'free. LOOK']);
  assert.equal((await book(missed)).status, 201, 'and it is really free');
});

test('moving somebody to an event with no price does not call it cheaper', async () => {
  const from = await addEvent({ member_price_cents: 5000, non_member_price_cents: 5000, registered: 1 });
  const to = await addEvent({ name: 'Summer Open' });
  const id = (await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered') returning id`, [from.id, MEMBER, FAMILY])).rows[0].id;
  const targets = (await ask(desk, 'GET', `/v1/events/registrations/${id}/targets`)).body.targets;
  assert.equal(targets.find((row: any) => row.id === to.id).memberPriceCents, null);
  const moved = (await ask(desk, 'POST', `/v1/events/registrations/${id}/move`, { targetEventId: to.id })).body;
  assert.equal(moved.priceDeltaCents, 0);
  assert.equal(moved.priceNote, 'No price is set for Summer Open. Nothing was charged or refunded. Staff check what is owed.');
});

test('the member app and the event link do not sell a Go Ninja date that goninja.net sells, and until then both do', async () => {
  const camp = await addEvent({ name: 'Summer Camp Week 1', event_type: 'camp', brand: 'goninja', location_id: 'goninjaW', all_schools: true, show_in_lvlup_member_portal: true, member_price_cents: 0, non_member_price_cents: 0 });
  const linkOf = async () => (await shown(camp)).publicUrl;
  const url = `https://lvlupma.com/events/${camp.slug}`;
  assert.equal((await join(camp)).body.registration.persisted, true, 'while goninja.net does not sell it, it works as before');
  assert.deepEqual([(await book(camp)).status, await linkOf()], [201, url]);
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  await pool.query(`insert into gn_settings (location_id, book_nights_on) values ('goninjaW', true) on conflict (location_id) do update set book_nights_on = true`);
  assert.equal((await join(camp)).status, 200, 'only nights are sold there');
  assert.deepEqual([(await ask('', 'GET', `/v1/public/events/${camp.slug}`)).status, await linkOf()], [200, url]);
  await pool.query('delete from event_registrations');
  await pool.query('update events set registered = 0');
  await pool.query(`insert into gn_settings (location_id, book_weeks_on) values ('goninjaW', true) on conflict (location_id) do update set book_weeks_on = true`);
  assert.equal(code(await join(camp)), 'book_on_goninja');
  assert.equal(code(await ask(parent, 'POST', '/v1/family/event-checkout/quote', { eventId: camp.id, memberIds: [MEMBER] })), 'book_on_goninja');
  assert.equal(code(await book(camp)), 'book_on_goninja');
  assert.deepEqual([(await shown(camp)).signupNote, await linkOf()], ['Book this one on goninja.net', null]);
  assert.deepEqual(await saved(camp), NOTHING);
});

test('the old camp list leaves out a week with no price', async () => {
  await addEvent({ name: 'Summer Camp Week 1', event_type: 'camp', brand: 'goninja', location_id: 'goninjaW' });
  await addEvent({ name: 'Summer Camp Week 2', event_type: 'camp', brand: 'goninja', location_id: 'goninjaW', non_member_price_cents: 29900 });
  assert.deepEqual((await listCampWeeks(pool as any, { asOf: TODAY })).map(week => [week.title, week.priceCents]), [['Summer Camp Week 2', 29900]]);
});

test('a GymDesk load with no price leaves it blank, and never erases a price typed here', async () => {
  const load = async (rows: string[]) => {
    const schedule = parseScheduleCsv(['session_id,name,date,start_time,end_time,capacity,price,member_price', ...rows].join('\n'), 'waunakee');
    const school = { locationId: 'waunakee', schedule, bookings: [], bookingRejected: 0, payments: [], roster: [] };
    return applyRegistrationsImport(pool as any, planRegistrations({ batch: 'noprice1', asOf: TODAY, schools: [school], overrides: new Map(), testPasses: [], context: await loadContext(pool as any, [school] as any) } as any));
  };
  const day = inDays(25);
  const rows = [`901,Spring Tournament,${day},09:00,12:00,40,,`, `902,Winter Tournament,${day},09:00,12:00,40,0,`, `903,Fall Tournament,${day},09:00,12:00,40,,50.00`];
  await load(rows);
  const prices = async () => Object.fromEntries((await pool.query(`select name, price_cents, member_price_cents, non_member_price_cents from events`)).rows
    .map(row => [row.name.split(' ')[0], [row.price_cents, row.member_price_cents, row.non_member_price_cents]]));
  assert.deepEqual(await prices(), { Spring: [null, null, null], Winter: [0, 0, 0], Fall: [null, 5000, 5000] });
  await pool.query(`update events set published = true, slug = 'spring-tournament' where name = 'Spring Tournament'`);
  assert.equal(code(await book({ slug: 'spring-tournament' })), 'price_not_set', 'the offer the load writes says 0, and that is not a price');
  await pool.query(`update events set price_cents = 6500, member_price_cents = 5000, non_member_price_cents = 6500 where name = 'Spring Tournament'`);
  await load([rows[0].replace(',40,', ',30,'), ...rows.slice(1)]);
  assert.deepEqual((await prices()).Spring, [6500, 5000, 6500]);
  assert.equal((await pool.query(`select capacity from events where name = 'Spring Tournament'`)).rows[0].capacity, 30, 'the rest of the row is still updated');
  const again: any = await load([rows[0].replace(',40,', ',30,'), ...rows.slice(1)]);
  assert.equal(again.updated ?? 0, 0, 'the same file again changes nothing');
});

test('a coach cannot make an event free by asking for it at another school', async () => {
  const event = await addEvent({ location_id: 'verona' });
  assert.notEqual((await ask(coach, 'PATCH', `/v1/events/admin/${event.id}`, { free: true })).status, 200);
});
