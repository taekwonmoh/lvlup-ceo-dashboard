/** Two payers share a child. Every page a family login can open is asked for by each of them, and neither finds the other's money or contact details. */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { makeWorld, type World } from './billing-world.ts';
import { everyPath } from './every-path.ts';
import { addGuardian, payerCard, paymentsOf, sharesOf, splitKid, type Payer, type SplitKid } from './split-world.ts';
import { splitCalls } from './split-calls.ts';

let w: World;
before(async () => { w = await makeWorld('crm_split_privacy_test'); });
after(async () => { await w.pool.end(); });

const env = { CARD_ON_FILE_ENABLED: '1', MANUAL_PAYMENTS_ENABLED: '1', PRO_SHOP_ENABLED: '1' };
/** Things only one payer may read. The words are made up so that finding one means a leak. */
const SECRET = {
  pat: { last: 'Quillfeather', email: 'pat.private@example.test', phone: '+16085550171', buys: 'Marigold bag', contact: 'Rosalind' },
  lee: { last: 'Thistlewood', email: 'lee.private@example.test', phone: '+16085550182', buys: 'Cobalt gloves', contact: 'Bartholomew' },
};
const CAMP_KEY = 'press-of-pay-for-camp';
type Side = keyof typeof SECRET;
type Scene = { kid: SplitKid; third: Payer; student: string; hidden: Record<Side, string[]>; ids: string[] };

async function scene(): Promise<Scene> {
  await w.reset();
  const kid = await splitKid(w, { percent: 37 });
  const hidden = { pat: [] as string[], lee: [] as string[] };
  const ids = [kid.member, kid.family, kid.membership, kid.schedule];
  for (const side of ['pat', 'lee'] as const) {
    const [who, secret] = [kid[side], SECRET[side]];
    if (side === 'pat') await w.pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone) values ($1, $2, 'emergency', 'Neighbor', 'Sample', '+16085550160')`, [kid.family, kid.member]);
    await w.pool.query('update guardians set last_name = $2, email = $3, phone = $4 where id = $1', [who.id, secret.last, secret.email, secret.phone]);
    who.email = secret.email;
    await w.deskPaid(kid.family, '2026-12-20', side === 'pat' ? 3111 : 4222, { payerGuardianId: who.id, lines: [{ category: 'retail', description: secret.buys, amountCents: side === 'pat' ? 3111 : 4222 }] });
    const contact = (await w.one(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, email, added_by_guardian_id) values ($1, $2, 'emergency', $3, 'Sample', $4, $5, $6) returning id::text as id`,
      [kid.family, kid.member, secret.contact, side === 'pat' ? '+16085550191' : '+16085550192', `${secret.contact.toLowerCase()}@example.test`, who.id])).id;
    const thread = (await w.one(`insert into message_threads (family_id, member_id, location_id, subject, guardian_id, last_message_at) values ($1, $2, 'waunakee', $3, $4, now()) returning id::text as id`,
      [kid.family, kid.member, `About ${secret.buys}`, who.id])).id;
    await w.pool.query(`insert into messages (thread_id, sender_type, body) values ($1, 'staff', $2)`, [thread, `Your ${secret.buys} is here`]);
    const profile = await w.one(`select pp.id::text as id, pp.last4 from payment_profiles pp join payer_payment_methods o on o.payment_profile_id = pp.id where o.guardian_id = $1`, [who.id]);
    const order = (await w.one(`insert into pro_shop_orders (family_id, member_id, location_id, fulfillment_method, pickup_location_id, fulfillment_status, subtotal_cents, total_cents, payer_guardian_id)
      values ($1, $2, 'waunakee', 'studio_pickup', 'waunakee', 'ordered', $3, $3, $4) returning id::text as id`, [kid.family, kid.member, side === 'pat' ? 5177 : 6288, who.id])).id;
    ids.push(contact, thread, profile.id, who.id, order);
    // The studio's own copy of this parent, on the pickup list.
    await w.pool.query(`insert into member_contacts (family_id, member_id, kind, first_name, last_name, phone, relationship, label) values ($1, $2, 'pickup', $3, $4, $5, $6, $6)`,
      [kid.family, kid.member, side === 'pat' ? 'Pat' : 'Lee', secret.last, secret.phone, `Parent called ${secret.last}`]);
    // A waiver this parent signed, and a hold they asked for.
    const waiver = `signed-by-${side}-${kid.member}`;
    await w.pool.query(`insert into waiver_template_versions (id, template_code, version_number, body, sections, published) values ('privacy-v9', 'lvlup_membership', 9, 'Made up words.', '[]'::jsonb, true) on conflict do nothing`);
    await w.pool.query(
      `insert into waiver_signed_records (id, template_code, version_id, version_number, signed_text, participant_id, participant_name, minor, typed_name, guardian_name, relationship, drawn_signature, signed_at,
         ip_address, user_agent, document_hash, record_hash, consent_text, consent_accepted, pdf_sha256, pdf_bytes, signer_group_id, subject_kind, subject_id)
       values ($1, 'lvlup_membership', 'privacy-v9', 9, $2, $3, 'Riley Sample', true, $4, $4, 'Parent', $5, '2026-12-19T18:00:00Z', '127.0.0.1', 'test', repeat('a', 64), repeat('b', 64), 'I agree to sign.', true, repeat('c', 64),
         decode(repeat('00', 100), 'hex'), $1, 'member', $3)`,
      [waiver, `Signed by ${side === 'pat' ? 'Pat' : 'Lee'} ${secret.last} for Riley.`, kid.member, `${side === 'pat' ? 'Pat' : 'Lee'} ${secret.last}`, `drawn:${side === 'pat' ? '4141 4242' : '5151 5252'}`]);
    ids.push(waiver);
    hidden[side].push(side === 'pat' ? '4141 4242' : '5151 5252');
    const hold = (await w.one(`insert into family_holds (family_id, location_id, member_id, start_on, end_on, placed_by_email, placed_by_name) values ($1, 'waunakee', $2, $3::date, $3::date + 40, $4, $5) returning id::text as id`,
      [kid.family, kid.member, side === 'pat' ? '2027-08-01' : '2027-10-01', secret.email, `${side === 'pat' ? 'Pat' : 'Lee'} ${secret.last}`])).id;
    await w.pool.query(`insert into family_hold_students (family_hold_id, member_id, hold_year) values ($1, $2, $3)`, [hold, kid.member, side === 'pat' ? 2027 : 2028]);
    await w.pool.query(`insert into holds (membership_id, start_on, end_on, reason, status, family_hold_id) values ($1, $2::date, $2::date + 40, 'travel', 'approved', $3)`, [kid.membership, side === 'pat' ? '2027-08-01' : '2027-10-01', hold]);
    hidden[side].push(order, side === 'pat' ? '5177' : '6288');
    hidden[side].push(secret.last, secret.email, secret.phone, secret.buys, who.id, profile.id, who.profile, `"${profile.last4}"`, side === 'pat' ? '3111' : '4222', side === 'pat' ? '6085550191' : '6085550192', `${secret.contact.toLowerCase()}@example`);
  }
  // Pat pays online for a camp. Lee may see that the student is going.
  const camp = (await w.one(`insert into events (slug, name, brand, location_id, event_type, starts_on, capacity, price_cents, member_price_cents, published) values ('winter-camp-' || gen_random_uuid(), 'Winter Camp', 'lvlup', 'waunakee', 'camp', current_date + 20, 10, 7399, 7399, true) returning id::text as id`)).id;
  const bought = (await w.one(`insert into event_orders (claim_key, event_id, location_id, merchant_location_id, family_id, payer_guardian_id, buyer_name, buyer_email, attendees, seats, form_data, quote, total_cents, invoice_number, method_label, last4, status)
    values ($1, $2, 'waunakee', 'waunakee', $3, $4, 'Pat', $5, $6::jsonb, 1, '{}', $7::jsonb, 7399, 'evtprivate9', 'Visa ending 7071', '7071', 'paid') returning id::text as id`,
    [`event:${CAMP_KEY}`, camp, kid.family, kid.pat.id, SECRET.pat.email, JSON.stringify([{ memberId: kid.member, name: 'Riley', listCents: 7399, discountCents: 0, feeCents: 0, totalCents: 7399 }]),
      JSON.stringify({ eventName: 'Winter Camp', startsOn: null, startTime: null, tierName: null, promoLabel: null, subtotalCents: 7399, discountCents: 0, feeCents: 0, totalCents: 7399 })])).id;
  await w.pool.query(`insert into event_registrations (event_id, member_id, family_id, status, order_id, amount_paid_cents, payment_status, registered_at) values ($1, $2, $3, 'registered', $4, 7399, 'paid', now())`, [camp, kid.member, kid.family, bought]);
  await w.pool.query(`insert into manual_payments (payment_ref, location_id, member_id, family_id, paid_on, amount_cents, status, kind, method, method_label, source, recorded_by, claim_key, invoice_number, payer_guardian_id)
    values (gen_random_uuid(), 'waunakee', $1, $2, '2027-01-02', 7399, 'paid', 'events', 'card', 'Visa ending 7071', 'event', $3, $4, 'evtprivate9', $5)`, [kid.member, kid.family, SECRET.pat.email, `event:${CAMP_KEY}`, kid.pat.id]);
  hidden.pat.push('evtprivate9', 'ending 7071', '"amountCents":7399', '"paidCents":7399');
  // January: Pat's share is paid by card, Lee's is declined.
  w.answers.set(kid.lee.profile, ['decline']);
  await w.run();
  assert.deepEqual((await sharesOf(w, kid, '2027-01-01')).map(row => row.status), ['paid', 'declined']);
  for (const row of await paymentsOf(w, kid)) { ids.push(row.ref); hidden.pat.push(row.ref, String(row.transaction_id)); }
  for (const row of await sharesOf(w, kid, '2027-01-01')) { ids.push(row.id); hidden[row.slot === 1 ? 'pat' : 'lee'].push(row.id); }
  const third = await addGuardian(w, kid.family, 'Gran', { email: 'gran.private@example.test' });
  await w.pool.query(`update members set email = 'kid.private@example.test' where id = $1`, [kid.member]);
  return { kid, third, student: 'kid.private@example.test', hidden, ids };
}

const guardian = (email: string, s: Scene) => w.login({ role: 'guardian', email, familyIds: [s.kid.family], platformRole: undefined, canFinance: undefined });
async function viewing(s: Scene, guardianId?: string): Promise<string> {
  const res = await w.call(w.login(), 'POST', '/v1/desk/view-as', { memberId: s.kid.member, ...(guardianId ? { guardianId } : {}) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return 'Bearer ' + /va_[\w-]+/.exec(res.body.url)![0];
}

/** Every GET in the CRM, with every id of this family in it. Returns what came back that holds one of the words. */
async function leaks(s: Scene, who: string, words: string[]): Promise<{ found: string[]; opened: Set<string> }> {
  const found: string[] = [];
  const opened = new Set<string>();
  const marker = '00000000-0000-4000-8000-00000000000a';
  const more = ['families/:id/contacts', 'families/:id/statements', 'families/:id/timeline', 'families/:id/credits', 'families/:id/switcher', 'members/:id/timeline', 'members/:id/eligibility', 'members/:id/documents',
    'messages/threads/:id', 'messages/threads/:id/messages', 'family/waivers/signed/:id', `family/event-checkout/${CAMP_KEY}`].map(path => '/v1/' + path.replace(':id', marker));
  for (const path of new Set([...everyPath(marker), ...more])) {
    if (path.startsWith('/v1/view-as')) continue;
    const query = `?memberId=${s.kid.member}&familyId=${s.kid.family}`;
    for (const id of path.includes(marker) ? s.ids : ['']) {
      const url = (id ? path.replaceAll(marker, id) : path) + query;
      const res = await w.call(who, 'GET', url, undefined, env).catch(err => ({ status: 500, body: String(err) }));
      if (res.status < 300) opened.add(path.replaceAll(marker, ':id'));
      // An id that was in the question may be in the answer.
      const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body) || '';
      // Four digits can be part of any random id.
      const plain = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'id');
      const hits = words.filter(word => word !== id && (word.length < 7 ? plain : text).includes(word));
      if (hits.length) found.push(`${path.replaceAll(marker, ':id')} shows ${hits.join(', ')}`);
    }
  }
  return { found: [...new Set(found)], opened };
}

test('no page shows one payer the other one, and a third parent or the student sees neither', { timeout: 300_000 }, async () => {
  const s = await scene();
  const both = [...s.hidden.pat, ...s.hidden.lee];
  const people: Array<[string, string, string[]]> = [
    ['Pat', guardian(s.kid.pat.email, s), s.hidden.lee],
    ['Lee', guardian(s.kid.lee.email, s), s.hidden.pat],
    ['a third parent', guardian(s.third.email, s), both],
    ['the student', w.login({ role: 'member', email: s.student, memberId: s.kid.member, familyIds: [s.kid.family], platformRole: undefined, canFinance: undefined }), both],
    ['staff viewing as Pat', await viewing(s, s.kid.pat.id), s.hidden.lee],
    ['staff viewing as Lee', await viewing(s, s.kid.lee.id), s.hidden.pat],
  ];
  for (const [name, who, words] of people) {
    const { found, opened } = await leaks(s, who, words);
    assert.deepEqual(found, [], name);
    assert.ok(opened.has('/v1/me/billing') || opened.has('/v1/me/split'), `${name} opened ${opened.size} pages`);
  }
  // The test looks at pages that hold these things: each payer does find their own.
  const own = await leaks(s, guardian(s.kid.pat.email, s), s.hidden.pat);
  for (const page of ['/v1/me/billing', '/v1/me/payment-methods', '/v1/messages/threads', '/v1/families/:id/statements', '/v1/families/:id/timeline', '/v1/pro-shop/orders', '/v1/family/reservations', `/v1/family/event-checkout/${CAMP_KEY}`]) assert.ok(own.found.some(line => line.startsWith(page + ' ')), `${page}: ${own.found.join('; ')}`);
});

test('after one of them pays the whole bill again, cards, receipts, and an unpaid share are still private', { timeout: 300_000 }, async () => {
  const s = await scene();
  const card = await w.one(`select pp.id::text as id, pp.last4 from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id where o.guardian_id = $1`, [s.kid.pat.id]);
  const shares = await sharesOf(w, s.kid, '2027-01-01');
  const receipts = (await paymentsOf(w, s.kid)).map(row => row.ref);
  const calls = splitCalls(w);
  await calls.staff('POST', `splits/${s.kid.split}/end`);
  await calls.choose(s.kid.split, { guardianId: s.kid.pat.id, profileId: card.id, agreed: true, agreedOn: '2027-01-01' });
  const pats = [card.id, `"${card.last4}"`, `ending ${card.last4}`, s.kid.pat.profile, shares[0].id, ...receipts];
  // One rule on every page: the other parent's name, address, number, contacts, messages, hold, and waiver stay theirs, for whoever pays now too.
  for (const [name, email, words] of [['Lee', s.kid.lee.email, [...pats, ...s.hidden.pat]], ['Pat', s.kid.pat.email, [shares[1].id, s.kid.lee.profile, ...s.hidden.lee]], ['a third parent', s.third.email, [...pats, shares[1].id, ...s.hidden.pat, ...s.hidden.lee]]] as const) {
    const { found, opened } = await leaks(s, guardian(email, s), [...words]);
    assert.deepEqual(found, [], name);
    for (const page of ['/v1/family/contacts', '/v1/families/:id', '/v1/families/:id/contacts', '/v1/families/:id/timeline', '/v1/me/holds', '/v1/family/waivers/signed/:id']) assert.ok(opened.has(page), `${name} opened ${page}`);
  }
  // Each of them still finds what is theirs.
  const own = await leaks(s, guardian(s.kid.lee.email, s), s.hidden.lee);
  for (const page of ['/v1/family/contacts', '/v1/families/:id', '/v1/families/:id/timeline', '/v1/me/holds', '/v1/family/waivers/signed/:id']) assert.ok(own.found.some(line => line.startsWith(page + ' ')), `${page}: ${own.found.join('; ')}`);
});

test('a contact that is really the other parent has no name, and a signed waiver says only that it is signed, during the split and after it', async () => {
  const s = await scene();
  const calls = splitCalls(w);
  const card = await w.one(`select pp.id::text as id from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id where o.guardian_id = $1`, [s.kid.pat.id]);
  const get = async (who: string, path: string) => (await w.call(who, 'GET', path, undefined, env)).body;
  for (const when of ['during', 'after']) {
    if (when === 'after') {
      await calls.staff('POST', `splits/${s.kid.split}/end`);
      await calls.choose(s.kid.split, { guardianId: s.kid.pat.id, profileId: card.id, agreed: true, agreedOn: '2027-01-01' });
    }
    for (const [side, other] of [['pat', 'lee'], ['lee', 'pat']] as const) {
      const who = guardian(s.kid[side].email, s);
      for (const path of ['/v1/family/contacts', `/v1/families/${s.kid.family}/contacts`]) {
        const rows = (await get(who, path)).contacts;
        assert.equal(rows.length, 5, `${when} ${side} ${path}`);
        const hidden = rows.filter((row: any) => row.firstName === 'Another parent');
        assert.deepEqual(hidden.map((row: any) => [row.lastName || '', row.relationship || '', row.phone || '', row.email || '']), [['', '', '', '']], `${when} ${side} ${path}`);
        assert.ok(rows.some((row: any) => row.lastName === SECRET[side].last), 'their own is there');
        assert.ok(!JSON.stringify(rows).includes('5550160') && !JSON.stringify(rows).includes('0160'), 'a number nobody’s name is on is shown to neither');
        assert.ok(rows.some((row: any) => row.firstName === SECRET[other].contact), 'the name of somebody else the other parent added stays');
      }
      const theirs = (await get(who, `/v1/family/waivers/signed/signed-by-${other}-${s.kid.member}`)).signature;
      assert.deepEqual(theirs, { id: `signed-by-${other}-${s.kid.member}`, participant_id: s.kid.member, participant_name: 'Riley Sample', signed_on: '2026-12-19' }, `${when} ${side}`);
      const own = (await get(who, `/v1/family/waivers/signed/signed-by-${side}-${s.kid.member}`)).signature;
      assert.deepEqual([own.typed_name.split(' ')[1], own.drawn_signature.slice(0, 6), own.minor], [SECRET[side].last, 'drawn:', undefined]);
    }
  }
  // Staff see every name.
  const staff = JSON.stringify(await get(w.login(), `/v1/families/${s.kid.family}/contacts`));
  for (const side of ['pat', 'lee'] as const) assert.ok(staff.includes(SECRET[side].last));
});

test('a payer cannot change or use what is the other one’s', async () => {
  const s = await scene();
  const [pat, lee] = [guardian(s.kid.pat.email, s), guardian(s.kid.lee.email, s)];
  const card = (await w.one('select payment_profile_id::text as id from payer_payment_methods where guardian_id = $1', [s.kid.lee.id])).id;
  const contact = (await w.one('select id::text as id from member_contacts where added_by_guardian_id = $1', [s.kid.lee.id])).id;
  const thread = (await w.one('select id::text as id from message_threads where guardian_id = $1', [s.kid.lee.id])).id;
  const before = JSON.stringify([await w.rows('select * from payer_payment_methods order by 1, 2'), await w.rows('select * from member_contacts order by id'), await w.rows('select * from messages order by id')]);
  for (const [method, path, body] of [
    ['POST', `/v1/me/payment-methods/${card}/default`, {}],
    ['POST', `/v1/me/payment-methods/${card}/remove`, {}],
    ['DELETE', `/v1/family/contacts/${contact}`, {}],
    ['PATCH', `/v1/family/contacts/${contact}`, { firstName: 'Changed' }],
    ['POST', `/v1/messages/threads/${thread}/messages`, { body: 'Hello' }],
    ['POST', `/v1/messages/${thread}`, { body: 'Hello' }],
    ['POST', `/v1/billing/splits/${s.kid.split}/end`, {}],
    ['POST', `/v1/billing/shares/${s.ids.at(-1)}/record`, { method: 'cash', amountCents: 100 }],
  ] as const) {
    const res = await w.call(pat, method, path, body, env);
    assert.ok(res.status >= 400 && res.status < 500, `${method} ${path} answered ${res.status}`);
    assert.doesNotMatch(JSON.stringify(res.body), /Thistlewood|lee\.private/);
  }
  assert.equal(JSON.stringify([await w.rows('select * from payer_payment_methods order by 1, 2'), await w.rows('select * from member_contacts order by id'), await w.rows('select * from messages order by id')]), before);
  // Lee can see the declined share. Pat is not told.
  assert.match(JSON.stringify((await w.call(lee, 'GET', '/v1/me/split', undefined, env)).body), /declined/);
  assert.doesNotMatch(JSON.stringify((await w.call(pat, 'GET', '/v1/me/split', undefined, env)).body), /declined/);
});

test('staff choose whose page to open', async () => {
  const s = await scene();
  const asked = await w.call(w.login(), 'POST', '/v1/desk/view-as', { memberId: s.kid.member });
  assert.deepEqual([asked.status, asked.body.error.code], [409, 'choose_payer']);
  const page = (await w.call(await viewing(s, s.kid.lee.id), 'GET', '/v1/me/split', undefined, env)).body;
  assert.deepEqual([page.readOnly, page.you, page.shares[0].yourShareCents], [true, 'payer', 13167]);
});

test('a family without a split sees what it saw before, both parents alike', async () => {
  await w.reset();
  const kid = await w.kid({ cents: 20900 });
  const second = await addGuardian(w, kid.family, 'Lee');
  await w.run();
  const first = await w.one(`select g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and gf.role = 'payer'`, [kid.family]);
  const read = async (email: string, path: string) => (await w.call(w.login({ role: 'guardian', email, familyIds: [kid.family], platformRole: undefined, canFinance: undefined }), 'GET', path, undefined, env)).body;
  for (const path of ['/v1/me/billing', '/v1/me/payment-methods', '/v1/family/contacts']) assert.deepEqual(await read(first.email, path), await read(second.email, path), path);
  assert.match(JSON.stringify(await read(second.email, '/v1/me/billing')), /20900/);
  assert.deepEqual(await read(first.email, '/v1/me/split'), { readOnly: false, separate: false, you: null, shares: [], open: [], contactEmail: null, note: null });
});
