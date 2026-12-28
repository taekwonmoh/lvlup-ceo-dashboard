/**
 * Counting who gets a newsletter: the same answer as before, with a number of queries that does not
 * grow with the number of people. Made-up families only. Nothing is sent anywhere.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resolveMemberIds, resolveRecipients, resolveRecipientsTogether } from '../src/audience.ts';
import type { Actor } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { suppress } from '../src/message-suppressions.ts';
import { planAudience, readAudience } from '../src/newsletter-audience.ts';
import { stopNewsletters } from '../src/newsletter-optouts.ts';
import type { Sql } from '../src/query.ts';
import { bootstrapDatabase } from './bootstrap.ts';
import { planAudienceOneByOne } from './newsletter-audience-one-by-one.ts';

const NAME = 'crm_newsletter_audience_speed';
const FIRST = ['Riley', 'Jordan', 'Casey', 'Avery', 'Quinn', 'Rowan', 'Sage', 'Emery'];

let pool: pg.Pool;
let rankName = '';
const groups: { picked: string; rule: string; program: string } = { picked: '', rule: '', program: '' };
const picked: { members: string[]; leads: string[] } = { members: [], leads: [] };

const owner = { role: 'admin', platformRole: 'owner', email: 'staff@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: false } as unknown as Actor;
const veronaLead = { role: 'staff', platformRole: 'school_lead', email: 'lead@example.test', locationIds: ['verona'], familyIds: [], memberId: null, canFinance: false } as unknown as Actor;

/** Every query that goes through it is counted. */
function counted(db: Sql): { db: Sql; asked: () => number } {
  let n = 0;
  return { db: { query: (text, params) => { n += 1; return db.query(text, params); } }, asked: () => n };
}

const one = async (sql: string, params: unknown[] = []) => String((await pool.query(sql + ' returning id', params)).rows[0].id);

/**
 * One school with `count` families. Which family has what depends only on its place in the list, so
 * a small school and a large one hold the same kinds of families: a second email, a shared inbox, an
 * unsubscribe, a "no" on a form and in a sign-in, a split bill, another adult who asked for a copy.
 */
async function seedSchool(tag: string, locationId: string, count: number) {
  const plan = await one(`insert into plans (location_id, name, program, amount_cents, interval) values ($1, 'Standard', 'taekwondo', 100, 'monthly')`, [locationId]);
  const made = (i: number, step: number) => new Date(Date.UTC(2026, 0, 1, 0, i * 10 + step)).toISOString();
  let lastPayer = '';
  const members: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const family = await one(`insert into families default values`);
    const email = i % 11 === 8 ? ` Parent${i}.${tag}@Example.test ` : `parent${i}.${tag}@example.test`;
    const plainEmail = email.trim().toLowerCase();
    let payer = '';
    if (i % 7 === 3 && lastPayer) {
      // Two families, one inbox: the same parent pays for both.
      payer = lastPayer;
    } else if (i % 10 !== 7) {
      payer = await one(
        `insert into guardians (email, secondary_email, first_name, last_name, created_at) values ($1, $2, 'Pat', $3, $4)`,
        [email, i % 4 === 2 ? `second${i}.${tag}@example.test` : null, `Sample${i}`, made(i, 5)],
      );
    }
    if (payer) await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, payer]);
    if (payer && i % 7 !== 3) lastPayer = payer;
    if (i % 5 === 1) {
      // Another adult on the family, added before the payer was. They asked for their own copy.
      const other = await one(`insert into guardians (email, first_name, last_name, created_at) values ($1, 'Lee', $2, $3)`, [`other${i}.${tag}@example.test`, `Sample${i}`, made(i, 1)]);
      await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [family, other]);
      await pool.query(`insert into message_choices (email, newsletters, updated_by) values ($1, true, $1)`, [`other${i}.${tag}@example.test`]);
    }
    if (payer && i % 12 === 9) {
      const second = await one(`insert into guardians (email, first_name, last_name, created_at) values ($1, 'Sam', $2, $3)`, [`split${i}.${tag}@example.test`, `Sample${i}`, made(i, 7)]);
      await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [family, second]);
      const split = await one(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, $2, 'percent', 50, '2026-01-01', 'test')`, [family, locationId]);
      await pool.query(`insert into payment_split_payers (split_id, slot, guardian_id) values ($1, 1, $2), ($1, 2, $3)`, [split, payer, second]);
    }
    if (i % 6 === 4) await suppress(pool, 'email', plainEmail, 'email_unsubscribe');
    if (i % 8 === 5) await stopNewsletters(pool, plainEmail, 'link');
    if (payer && i % 9 === 6) await pool.query(`insert into notification_preferences (guardian_id, marketing, marketing_revoked_at) values ($1, false, now()) on conflict (guardian_id) do nothing`, [payer]);
    if (i % 13 === 10) await pool.query(`insert into message_choices (email, newsletters, updated_by) values ($1, false, $1)`, [plainEmail]);
    for (let kid = 0; kid < (i % 3 === 0 ? 2 : 1); kid += 1) {
      const member = await one(
        `insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, $2, $3, $4, '2016-05-01', $5)`,
        [family, locationId, FIRST[(i + kid * 3) % FIRST.length], `Sample${i}`, i % 14 === 11 ? 'inactive' : 'active'],
      );
      members.push(member);
      if (i % 2 === 0) {
        const membership = await one(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, $2, $3, 'active', '2026-01-01', '2026-01-01')`, [family, locationId, plan]);
        await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
      }
      if (i % 3 === 1) await pool.query(`insert into member_rank_events (member_id, rank_id, awarded_on, source) select $1, id, '2026-02-01', 'staff' from ranks where name = $2 limit 1`, [member, rankName]);
    }
  }
  const leads: string[] = [];
  for (let j = 0; j < Math.max(3, Math.floor(count / 4)); j += 1) {
    const email = j % 4 === 1 ? `parent0.${tag}@example.test` : j % 4 === 3 ? null : `lead${j}.${tag}@example.test`;
    if (j % 4 === 2) await stopNewsletters(pool, email, 'reply');
    if (j % 8 === 4) await suppress(pool, 'email', email, 'bounced');
    leads.push(await one(
      `insert into leads (location_id, guardian_name, email, child_name, source, first_name, last_name, status) values ($1, 'Lee Lead', $2, $3, 'web', 'Riley', $4, $5)`,
      [locationId, email, `Riley Lead${j}`, `Lead${j}`, j % 5 === 4 ? 'enrolled' : 'new'],
    ));
  }
  return { members, leads };
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${NAME}` });
  await migrate(pool);
  // In this test database only: the other adults who asked for a copy are part of the answer.
  await pool.query(`update crm_feature_flags set enabled = true where key = 'message_choices'`);
  rankName = String((await pool.query(`select name from ranks order by canonical_id limit 1`)).rows[0].name);
  const small = await seedSchool('s', 'deforest', 5);
  const large = await seedSchool('l', 'verona', 60);
  await seedSchool('w', 'waunakee', 9);
  picked.members = [large.members[2], large.members[9], large.members[40], small.members[1]];
  picked.leads = [large.leads[0], large.leads[4]];
  groups.picked = await one(`insert into member_groups (created_by, location_id, name, kind) values ('staff@example.test', 'verona', 'Picked', 'static')`);
  await pool.query(`insert into member_group_members (group_id, member_id) select $1, unnest($2::uuid[])`, [groups.picked, large.members.slice(10, 30)]);
  groups.rule = await one(`insert into member_groups (created_by, location_id, name, kind, rule_json) values ('staff@example.test', 'verona', 'Rule', 'rule', $1::jsonb)`, [JSON.stringify({ location: 'verona', ranks: [rankName], ageMin: 5 })]);
  groups.program = await one(`insert into member_groups (created_by, location_id, name, kind, rule_json) values ('staff@example.test', 'verona', 'Program rule', 'rule', $1::jsonb)`, [JSON.stringify({ location: 'verona', programs: ['taekwondo'] })]);
});

after(async () => { await pool.end(); });

const audiences = (): Array<[string, Record<string, unknown>, Actor?]> => [
  ['all members of one school', { locationIds: ['verona'], includeMembers: true }],
  ['members and leads of three schools', { locationIds: ['deforest', 'verona', 'waunakee'], includeMembers: true, includeLeads: true }],
  ['a built-in audience', { locationIds: ['verona', 'waunakee'], presets: ['active_taekwondo'] }],
  ['one program only', { locationIds: ['verona'], programs: ['taekwondo'] }],
  ['one rank, with members and every kind of lead', { locationIds: ['verona'], includeMembers: true, ranks: [rankName], includeLeads: true, leadStatuses: ['new', 'enrolled'] }],
  ['a hand-built saved group', { locationIds: ['verona'], groupIds: [groups.picked] }],
  ['a saved group that is a rule', { locationIds: ['verona'], groupIds: [groups.rule] }],
  ['a saved group that is a rule with a program', { locationIds: ['verona'], groupIds: [groups.program] }],
  ['people picked one by one', { locationIds: ['verona', 'deforest'], memberIds: picked.members, leadIds: picked.leads }],
  ['leads only', { locationIds: ['verona'], includeLeads: true }],
  ['a school lead at their own school', { locationIds: ['verona'], includeMembers: true, includeLeads: true }, veronaLead],
];

test('the fast count gives the same people, the same held-back reasons, and the same order as one at a time', async () => {
  const reasons = new Set<string>();
  for (const [what, bag, who] of audiences()) {
    const actor = who || owner;
    const audience = readAudience(bag, actor);
    const before = await planAudienceOneByOne(pool, actor, audience);
    const now = await planAudience(pool, actor, audience);
    assert.deepEqual(now, before, what);
    for (const row of now.held) reasons.add(row.reason);
  }
  // The made-up schools really hold what the planner has to tell apart.
  const all = await planAudience(pool, owner, readAudience({ locationIds: ['verona'], includeMembers: true, includeLeads: true }, owner));
  assert.ok(all.ready.length >= 40, String(all.ready.length));
  assert.deepEqual([...reasons].sort(), ['no_contact', 'opted_out', 'same_contact']);
  assert.ok(all.ready.some(person => person.email.startsWith('other')), 'another adult who asked for a copy is on the list');
  assert.ok(all.ready.some(person => person.email.startsWith('second')), 'a second email gets its own copy');
  assert.ok(all.ready.some(person => person.email.startsWith('split')), 'the other payer of a split bill gets a copy');
  assert.ok(!all.ready.some(person => /[A-Z ]/.test(person.email)), 'addresses are in small letters');
});

test('one lookup for many members gives the same lines as one member at a time', async () => {
  for (const location of ['deforest', 'verona', 'waunakee']) {
    const filter = { location, status: 'active' };
    assert.deepEqual(await resolveRecipientsTogether(pool, owner, { filter }), await resolveRecipients(pool, owner, { filter }), location);
  }
  const some = await resolveRecipients(pool, owner, { filter: { location: 'verona', status: 'active' }, includeIds: picked.members, excludeIds: [picked.members[1]] });
  assert.deepEqual(await resolveRecipientsTogether(pool, owner, { filter: { location: 'verona', status: 'active' }, includeIds: picked.members, excludeIds: [picked.members[1]] }), some);
  assert.ok(some.suppressed.length > 0 && some.willSend.length > 40);
});

test('the number of queries is the same for 5 families and for 60', async () => {
  const count = async (plan: typeof planAudience, locationId: string) => {
    const pair = counted(pool);
    const out = await plan(pair.db, owner, readAudience({ locationIds: [locationId], includeMembers: true, includeLeads: true }, owner));
    return { asked: pair.asked(), people: out.ready.length + out.held.length };
  };
  const few = await count(planAudience, 'deforest');
  const many = await count(planAudience, 'verona');
  assert.ok(many.people > few.people * 5, `${few.people} and ${many.people} people`);
  assert.equal(many.asked, few.asked, `${few.asked} queries for the small school, ${many.asked} for the large one`);
  assert.ok(many.asked <= 20, String(many.asked));
  // One at a time, the large school needs many times more.
  const fewBefore = await count(planAudienceOneByOne, 'deforest');
  const manyBefore = await count(planAudienceOneByOne, 'verona');
  assert.ok(manyBefore.asked > fewBefore.asked * 5 && manyBefore.asked > many.asked * 10, `${fewBefore.asked} and ${manyBefore.asked} before`);
  console.log(`queries: ${few.asked} for ${few.people} people, ${many.asked} for ${many.people} people (before: ${fewBefore.asked} and ${manyBefore.asked})`);
});

test('more schools and more saved groups are the only things that add queries', async () => {
  const ask = async (bag: Record<string, unknown>) => {
    const pair = counted(pool);
    await planAudience(pair.db, owner, readAudience(bag, owner));
    return pair.asked();
  };
  const oneSchool = await ask({ locationIds: ['verona'], includeMembers: true });
  const twoSchools = await ask({ locationIds: ['verona', 'waunakee'], includeMembers: true });
  assert.ok(twoSchools > oneSchool && twoSchools <= oneSchool * 2, `${oneSchool} then ${twoSchools}`);
});

test('two parents saved at the same moment: the family gets the same address as one family at a time', async () => {
  // An import saves both parents of a family in one go, so neither is older and nothing says who is
  // first. The fast count asks the one-family question for such a family, so it names the same
  // parent, whichever way round the two were tied to the family.
  const at = '2026-03-01T12:00:00.000Z';
  const later = '2026-03-02T12:00:00.000Z';
  const parent = (tag: string, i: number, when: string) => one(
    `insert into guardians (email, secondary_email, first_name, last_name, created_at) values ($1, $2, 'Pat', $3, $4)`,
    [`tie${tag}${i}@example.test`, `tie${tag}${i}.second@example.test`, `Tie${tag.toUpperCase()}${i}`, when],
  );
  const tie = (family: string, guardian: string, role: string) => pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [family, guardian, role]);
  let shared = 0;
  for (let i = 0; i < 30; i += 1) {
    const family = await one(`insert into families default values`);
    const kind = i % 5;
    if (kind === 3) {
      // A payer and another guardian saved at the same moment: the payer is first. Nothing is shared.
      await tie(family, await parent('a', i, at), i % 2 ? 'payer' : 'contact');
      await tie(family, await parent('b', i, at), i % 2 ? 'contact' : 'payer');
    } else if (kind === 4) {
      // Two payers, one saved a day later: the older one is first. Nothing is shared.
      await tie(family, await parent('a', i, i % 2 ? at : later), 'payer');
      await tie(family, await parent('b', i, i % 2 ? later : at), 'payer');
    } else {
      // Two payers, or two guardians with no payer, saved at the same moment.
      shared += 1;
      const pair = [await parent('a', i, at), await parent('b', i, at)];
      for (const guardian of i % 2 ? pair : [...pair].reverse()) await tie(family, guardian, kind === 2 ? 'contact' : 'payer');
    }
    await pool.query(`insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, 'eastmad', 'Riley', $2, '2016-05-01', 'active')`, [family, `Tie${String(i).padStart(2, '0')}`]);
  }
  await pool.query('analyze');
  const audience = readAudience({ locationIds: ['eastmad'], includeMembers: true }, owner);
  const asked: string[] = [];
  const watched: Sql = { query: (text, params) => { asked.push(text); return pool.query(text, params); } };
  const now = await planAudience(watched, owner, audience);
  assert.equal(now.ready.length, 60, 'each family: the first parent, at both of their addresses');
  assert.deepEqual(now, await planAudienceOneByOne(pool, owner, audience));
  const filter = { location: 'eastmad', status: 'active' };
  assert.deepEqual(await resolveRecipientsTogether(pool, owner, { filter }), await resolveRecipients(pool, owner, { filter }));
  // The one-family question is asked for the families where the first place is shared, and for no other.
  const oneFamily = asked.filter(text => /where gf\.family_id = \$1\s+order by case gf\.role when 'payer' then 0 else 1 end, g\.created_at\s+limit 1$/.test(text));
  assert.equal(oneFamily.length, shared);
  assert.equal(shared, 18);
  // That is all they add: the rest is no more than a school with no such family needs.
  const plain = counted(pool);
  await planAudience(plain.db, owner, readAudience({ locationIds: ['verona'], includeMembers: true }, owner));
  assert.ok(asked.length - shared <= plain.asked(), `${asked.length} with ${shared} shared first places, ${plain.asked()} with none`);
});

test('a saved rule group with a program counts its members, whatever the program code', async () => {
  // plans.program is a list of fixed words in the database (an enum), not plain text. Compared with
  // plain text as it was, Postgres refused the whole question (42883) and the count never came.
  const audience = readAudience({ locationIds: ['verona'], groupIds: [groups.program] }, owner);
  const now = await planAudience(pool, owner, audience);
  assert.deepEqual(now, await planAudienceOneByOne(pool, owner, audience));
  const onPlan = (await pool.query(
    `select m.id from members m
      where m.location_id = 'verona' and m.status = 'active'
        and exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id join plans p on p.id = ms.plan_id
                     where mm.member_id = m.id and ms.status = 'active' and p.program = 'taekwondo')`,
  )).rows.map(row => String(row.id)).sort();
  assert.ok(onPlan.length >= 20, String(onPlan.length));
  assert.deepEqual((await resolveMemberIds(pool, owner, { filter: { location: 'verona', programs: ['taekwondo'] } })).sort(), onPlan);
  const people = [...now.ready, ...now.held];
  assert.ok(now.ready.length >= 10, String(now.ready.length));
  for (const person of people) assert.ok(onPlan.includes(String(person.memberId)), 'only students of that program');

  // One made-up family at a school no other test counts: a student in each of two programs, and one in none.
  const family = await one(`insert into families default values`);
  const kid = async (first: string, program: string | null) => {
    const member = await one(`insert into members (family_id, location_id, first_name, last_name, birth_date, status) values ($1, 'goninjaV', $2, 'Sample', '2016-05-01', 'active')`, [family, first]);
    if (program) {
      const plan = await one(`insert into plans (location_id, name, program, amount_cents, interval) values ('goninjaV', $1, $2::program_code, 100, 'monthly')`, [`Plan ${program}`, program]);
      const membership = await one(`insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on) values ($1, 'goninjaV', $2, 'active', '2026-01-01', '2026-01-01')`, [family, plan]);
      await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, member]);
    }
    return member;
  };
  const ninja = await kid('Riley', 'goninja');
  const tiger = await kid('Jordan', 'mini_tigers');
  await kid('Casey', null);
  const at = async (programs: string[]) => (await resolveMemberIds(pool, owner, { filter: { location: 'goninjaV', programs } })).sort();
  const codes = (await pool.query(`select unnest(enum_range(null::program_code))::text as code`)).rows.map(row => String(row.code));
  assert.deepEqual(codes, ['taekwondo', 'mini_tigers', 'tigers', 'leadership', 'goninja']);
  for (const code of codes) {
    assert.deepEqual(await at([code]), code === 'goninja' ? [ninja] : code === 'mini_tigers' ? [tiger] : [], code);
  }
  assert.deepEqual(await at(['goninja', 'mini_tigers']), [ninja, tiger].sort(), 'two programs: a student of either');
  // A program the database does not know yet finds nobody. It is not an error.
  assert.deepEqual(await at(['adp']), []);
  assert.deepEqual(await at(['adp', 'goninja']), [ninja]);
  // The words go in as a parameter, never as part of the question.
  assert.deepEqual(await at([`goninja') or true --`]), []);
  const lines = await resolveRecipients(pool, owner, { filter: { location: 'goninjaV', programs: ['mini_tigers'] } });
  assert.deepEqual(lines.memberIds, [tiger]);
});
