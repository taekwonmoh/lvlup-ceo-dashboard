/**
 * Another adult on a family account: who may sign in, and who gets newsletters and school emails.
 *
 * It belongs to a person on the family's own contact list (family-contacts.ts), so there is one list
 * of people and not two. Switch: crm_feature_flags.family_logins, off by default.
 *
 *   PUT /v1/family/contacts/:id/access            { signIn, newsletters, manage }
 *   PUT /v1/desk/members/:id/contacts/:cid/access { signIn, newsletters, manage, allow }
 *   GET|POST /v1/public/family-email?t=           yes or no to newsletters, from the person's own inbox
 *
 * Somebody who may sign in is a parent of the family in every way that matters here: every student,
 * every class, and the saved cards. So:
 *   - a parent on the account, or a person the paying parent allowed, can add one. A student cannot;
 *   - only the paying parent, or a person they allowed, can take one away. The paying parent is not
 *     on this list, so nobody can take that one away;
 *   - an email that already belongs to somebody else in the CRM opens nothing. The parent gets the
 *     same words as always, and staff see it (family-requests.ts);
 *   - where two parents each pay a part, or did, only staff can add one, and that person sees no payments.
 *     Each of the two adds and removes their own people, and is told only of those. Neither reads the
 *     other one's name, people, or addresses here.
 * Such a person pays with the saved cards but never adds, changes, or removes one: only a parent does
 * (member-payment-methods.ts).
 *
 * Newsletters start after the person said yes from their own inbox, or signed in for the first time.
 * Once they said no, only they can turn them on again. A parent, staff, or a sign-in never can, and
 * nobody asks them again.
 */
import type { Actor } from './auth.ts';
import { SIDE_LOCATIONS } from './brand-side.ts';
import { isMadeUpEmail } from './email-send.ts';
import { ANOTHER_PARENT, contactRule } from './contact-rule.ts';
import { CrmError } from './errors.ts';
import { familyEmailTokenFits, queueFamilyInvite, queueFamilyMail, readFamilyEmailToken, type FamilyMailEnv } from './family-account-mail.ts';
import { sharedBills } from './family-payment-history.ts';
import { featureOn } from './feature-flags.ts';
import { resumeNewsletters } from './newsletter-optouts.ts';
import { payersOf } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { assertRateLimit } from './public-guard.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';

/** Most people a family can give a sign-in or newsletters. */
export const FAMILY_LOGIN_MAX = 5;
/** Every add can email a stranger, also when a switch goes off and on again, so one family can only do so many in a day. */
const ADDS_A_DAY = 10;

type Row = Record<string, any>;
export type Access = { signIn: boolean; newsletters: boolean; manage: boolean };
export type AccessView = Access & {
  /** 'waiting' until the person has signed in once. Also while staff check the email: the page says the same words. */
  state: 'waiting' | 'on' | 'off';
  newslettersState: 'waiting' | 'on' | 'off' | 'stopped';
};
/** Where this login stands in one family. `helper` was given a sign-in and nothing more. */
export type Place = 'payer' | 'parent' | 'manager' | 'helper' | null;

const str = (value: unknown) => String(value ?? '').trim();
const lower = (value: unknown) => str(value).toLowerCase();
const fullName = (row: Row | undefined) => `${str(row?.first_name)} ${str(row?.last_name)}`.trim();

export const familyLoginsOn = (db: Sql) => featureOn(db, 'family_logins');

export function isLead(actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead';
}

/** The family's parents, the paying one first. With nobody marked as paying it is the first one on file. */
export async function familyParents(db: Sql, familyId: string): Promise<Array<{ id: string; name: string; emails: string[]; payer: boolean }>> {
  const rows = (await db.query(
    `select g.id::text as id, g.first_name, g.last_name, g.email, g.secondary_email, gf.role::text as role
       from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = $1 order by (gf.role::text = 'payer') desc, g.created_at, g.id`,
    [familyId],
  )).rows as Row[];
  const marked = rows.some(row => row.role === 'payer');
  return rows.map((row, index) => ({
    id: str(row.id), name: fullName(row),
    emails: [...new Set([lower(row.email), lower(row.secondary_email)])].filter(email => email && !isMadeUpEmail(email)),
    payer: marked ? row.role === 'payer' : index === 0,
  }));
}

export async function placeInFamily(db: Sql, familyId: string, email: string): Promise<Place> {
  const mine = lower(email);
  const own = (await familyParents(db, familyId)).filter(parent => parent.emails.includes(mine));
  if (own.length) {
    if (own.some(parent => parent.payer)) return 'payer';
    // Each of two payers, also after the split has ended, looks after their own people. The routes let them touch nobody else's (isTheirs in family-contacts.ts).
    const scope = (await payersOf(db as unknown as Queryable, { role: 'guardian', email: mine }, [familyId])).get(familyId);
    return scope?.split?.terms.some(terms => terms.payers.some(payer => payer.guardianId === scope.guardianId)) ? 'payer' : 'parent';
  }
  if (!await familyLoginsOn(db)) return null;
  const row = (await db.query(
    `select can_manage from family_logins where family_id = $1 and email = $2 and can_sign_in and not needs_staff and now() is not null`, [familyId, mine],
  )).rows[0];
  return row ? (row.can_manage === true ? 'manager' : 'helper') : null;
}

const mayAdd = (place: Place) => place === 'payer' || place === 'parent' || place === 'manager';
const mayRemove = (place: Place) => place === 'payer' || place === 'manager';

/** The school a family's emails come from: where its first student trains. */
export async function familySchool(db: Sql, familyId: string): Promise<string> {
  const row = (await db.query(
    `select location_id from members where family_id = $1
      order by (status::text in ('active', 'hold', 'trial')) desc, (location_id = any($2::text[])) desc, created_at, id limit 1`,
    [familyId, [...SIDE_LOCATIONS.lvlup]],
  )).rows[0];
  return str(row?.location_id) || 'waunakee';
}

function view(row: Row): AccessView {
  const signIn = row.can_sign_in === true;
  const newsletters = row.wants_newsletters === true;
  const confirmed = newsletters && row.newsletters_confirmed_at != null;
  return {
    signIn, newsletters, manage: row.can_manage === true,
    state: !signIn ? 'off' : row.first_sign_in_at ? 'on' : 'waiting',
    // "Stopped" is only said of somebody who had said yes. Saying it earlier would tell the family
    // that this address is already known here and had unsubscribed.
    newslettersState: !newsletters ? 'off' : !confirmed ? 'waiting' : row.stopped === true ? 'stopped' : 'on',
  };
}

const ACCESS_SQL = `select fl.contact_id::text as contact_id, fl.email, fl.can_sign_in, fl.can_manage, fl.wants_newsletters, fl.needs_staff, fl.first_sign_in_at, fl.newsletters_confirmed_at,
    (exists (select 1 from message_suppressions s where s.channel = 'email' and s.address = fl.email)
      or exists (select 1 from newsletter_optouts o where o.email = fl.email)
      or exists (select 1 from message_choices c where c.email = fl.email and c.newsletters = false)) as stopped,
    exists (select 1 from message_choices c where c.email = fl.email and c.newsletters = false) as said_no
  from family_logins fl`;

/** The access of these contacts. Empty while the switch is off. `staff` also says who needs a look, and who said no to newsletters. */
export async function accessOfContacts(db: Sql, contactIds: string[], staff = false): Promise<Map<string, AccessView & { needsStaff?: boolean; saidNo?: boolean }>> {
  if (!contactIds.length || !await familyLoginsOn(db)) return new Map();
  const rows = (await db.query(`${ACCESS_SQL} where fl.contact_id = any($1::uuid[]) and now() is not null`, [contactIds])).rows as Row[];
  return new Map(rows.map(row => [str(row.contact_id), staff ? { ...view(row), needsStaff: row.needs_staff === true, saidNo: row.said_no === true } : view(row)]));
}

/** What the family's own page may offer this login. */
export async function accessRules(db: Sql, actor: Actor, familyId: string) {
  const place = await placeInFamily(db, familyId, actor.email);
  const split = (await sharedBills(db as unknown as Queryable, [familyId])).length > 0;
  const used = Number((await db.query(`select count(*)::int as n from family_logins where family_id = $1`, [familyId])).rows[0]?.n) || 0;
  return { canAdd: mayAdd(place), canRemove: mayRemove(place), canLetManage: place === 'payer', askSchool: split, max: FAMILY_LOGIN_MAX, left: Math.max(0, FAMILY_LOGIN_MAX - used) };
}

/**
 * What happened to the sign-ins of this family in the last month. The email about it can be stopped or
 * lost, so the parent who pays also reads it here: the ones that went to their own address, because in a
 * family with two payers the other one's people are not for them.
 */
export async function accessChanges(db: Sql, familyIds: string[], email: string): Promise<Array<{ on: string; what: 'added' | 'removed'; who: string; by: string; signIn: boolean }>> {
  if (!familyIds.length) return [];
  const split = await sharedBills(db as unknown as Queryable, familyIds);
  return (await db.query(
    `select to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, kind, words from family_account_mail
      where family_id = any($1::uuid[]) and kind in ('login_added', 'login_removed') and created_at > now() - interval '30 days'
        and (family_id <> all($2::uuid[]) or to_email = $3) order by created_at desc, id limit 10`, [familyIds, split, lower(email)],
  )).rows.map((row: Row) => ({ on: str(row.on_day), what: row.kind === 'login_added' ? 'added' as const : 'removed' as const, who: str(row.words?.who), by: str(row.words?.by), signIn: row.words?.signIn === true }));
}

/** The other records of the parent who pays here, where the same parent pays too. Their own people are not strangers there. */
async function sameParentElsewhere(db: Sql, familyId: string): Promise<string[]> {
  const payer = (await familyParents(db, familyId)).find(parent => parent.payer);
  if (!payer) return [];
  return (await db.query(
    `select gf.family_id::text as id from guardian_families gf where gf.guardian_id = $1 and gf.family_id <> $2
        and (gf.role::text = 'payer' or (select count(*) from guardian_families o where o.family_id = gf.family_id) = 1)`, [payer.id, familyId],
  )).rows.map((row: Row) => str(row.id));
}

/** Everybody else in the CRM who already uses this email. `own` are other records of the very parent who pays here. */
async function takenElsewhere(db: Sql, email: string, familyId: string, own: string[]): Promise<boolean> {
  return !!(await db.query(
    `select 1 from guardians g
      where (lower(btrim(g.email)) = $1 or lower(btrim(g.secondary_email)) = $1 or lower(btrim(g.email_2)) = $1)
        and not exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $2)
        and not (exists (select 1 from guardian_families gf where gf.guardian_id = g.id)
          and not exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id <> all($3::uuid[])))
     union all select 1 from members m where lower(btrim(m.email)) = $1
     union all select 1 from staff_users u where lower(btrim(u.email)) = $1 and u.active
     union all select 1 from family_logins fl where fl.email = $1 and fl.family_id <> $2 and (fl.needs_staff or fl.family_id <> all($3::uuid[]))
     limit 1`,
    [email, familyId, own],
  )).rows[0];
}

/**
 * A student's own email on another account. A parent's sign-in opens every account its email is on, so
 * giving this one a sign-in would also open that whole account, where they see only themself today.
 */
async function studentElsewhere(db: Sql, email: string, familyId: string): Promise<boolean> {
  return !!(await db.query(
    `select 1 from members m where lower(btrim(m.email)) = $1 and m.family_id <> $2
        and not exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id
                         where gf.family_id = m.family_id and $1 in (lower(btrim(g.email)), lower(btrim(g.secondary_email)))) limit 1`,
    [email, familyId],
  )).rows[0];
}

/** For a student's profile: this email was given a sign-in to a family that is not theirs. */
export async function isLoginElsewhere(db: Sql, email: string, familyId: string): Promise<boolean> {
  return await familyLoginsOn(db)
    && !!(await db.query(`select 1 from family_logins where email = $1 and family_id <> $2 and can_sign_in limit 1`, [lower(email), familyId])).rows[0];
}

/**
 * Two payers: who hears that this person was added or removed. The one who added them. For somebody the
 * school added, both, but not one from whom the contact is hidden because it is really the other parent.
 */
async function whoIsTold(tx: Sql, familyId: string, contact: Row, parents: Awaited<ReturnType<typeof familyParents>>): Promise<typeof parents> {
  const told: typeof parents = [];
  for (const parent of parents) {
    const scope = parent.emails[0] ? (await payersOf(tx as unknown as Queryable, { role: 'guardian', email: parent.emails[0] }, [familyId])).get(familyId) : undefined;
    if (!scope?.guardianId) continue;
    if (contact.added_by_guardian_id ? contact.added_by_guardian_id === scope.selfId : (await contactRule(tx, scope))(contact) !== 'nothing') told.push(parent);
  }
  return told;
}

async function audit(tx: Sql, input: { actor: Actor; by: 'staff' | 'family'; action: string; contactId: string; familyId: string; from: string; to: string; school: string }): Promise<void> {
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
     values ($1, $2, $3, $4, 'contact', $5, $6, 'familyLogin', $7, $8, $9, $10)`,
    [input.actor.email, input.actor.role, input.by === 'staff' ? 'staff' : 'parent', input.action, input.contactId, input.familyId, input.from, input.to, input.by === 'family', input.school],
  );
}

const inWords = (row: Row | undefined) => (row
  ? `${row.email}: ${[row.can_sign_in ? 'can sign in' : '', row.can_manage ? 'can add and remove people' : '', row.wants_newsletters ? 'newsletters' : '', row.needs_staff ? 'staff need to check the email' : ''].filter(Boolean).join(', ') || 'nothing'}`
  : 'nothing');

function readAccess(body: Row, was: Access): Access {
  const next = { ...was };
  for (const key of ['signIn', 'newsletters', 'manage'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new CrmError(400, 'bad_access', 'Choose on or off.');
    next[key] = body[key];
  }
  if (!next.signIn) next.manage = false;
  return next;
}

/**
 * Gives, changes, or takes away what one contact may do. One transaction with the contact itself.
 * Answers the same for an email nobody has and one that belongs to another family.
 */
export async function setAccess(tx: Sql, input: { actor: Actor; by: 'staff' | 'family'; contact: Row; body: Row }): Promise<AccessView | null> {
  const { actor, by, contact, body } = input;
  const familyId = str(contact.family_id);
  const contactId = str(contact.id);
  await tx.query(`select 1 from families where id = $1 for update`, [familyId]);
  const was = (await tx.query(`select * from family_logins where contact_id = $1`, [contactId])).rows[0] as Row | undefined;
  const before: Access = { signIn: was?.can_sign_in === true, newsletters: was?.wants_newsletters === true, manage: was?.can_manage === true };
  const want = readAccess(body, before);
  const allow = by === 'staff' && body.allow === true && was?.needs_staff === true;
  if (!allow && want.signIn === before.signIn && want.newsletters === before.newsletters && want.manage === before.manage) return was ? view(was) : null;

  const place = by === 'family' ? await placeInFamily(tx, familyId, actor.email) : null;
  const more = (want.signIn && !before.signIn) || (want.newsletters && !before.newsletters);
  const less = (!want.signIn && before.signIn) || (!want.newsletters && before.newsletters);
  const split = (await sharedBills(tx as unknown as Queryable, [familyId])).length > 0;
  if (more && str(contact.kind) !== 'other') throw new CrmError(400, 'bad_contact', 'Add this person as a contact first.');
  if (by === 'family') {
    // A parent sees only part of an email the school put in, so they cannot hand it a sign-in.
    if (more && contact.added_by !== 'family') throw new CrmError(403, 'studio_contact', 'The school added this contact. Ask the school to change it.');
    if (more && !mayAdd(place)) throw new CrmError(403, 'not_allowed', 'Ask the parent who pays to add people.');
    if (less && !mayRemove(place)) throw new CrmError(403, 'not_allowed', 'Only the parent who pays, or a person they allowed, can remove somebody.');
    if (want.manage !== before.manage && want.signIn && place !== 'payer') throw new CrmError(403, 'not_allowed', 'Only the parent who pays can choose who adds and removes people.');
    if (want.signIn && !before.signIn && split) throw new CrmError(409, 'ask_school', 'Two parents each pay a part on this account. Ask the school to add a sign-in.');
  } else if ((want.signIn !== before.signIn || want.manage !== before.manage || allow) && !isLead(actor)) {
    throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can change who signs in.');
  }

  const school = await familySchool(tx, familyId);
  const who = fullName(contact);
  const parents = await familyParents(tx, familyId);
  const self = parents.find(parent => parent.emails.includes(lower(actor.email)));
  const doer = by === 'staff' ? 'Your school' : (self?.name || await helperName(tx, familyId, actor.email) || 'A parent');
  const tellPayer = async (kind: 'login_added' | 'login_removed') => {
    for (const parent of split ? await whoIsTold(tx, familyId, contact, parents) : parents.filter(parent => parent.payer).slice(0, 1)) {
      if (!parent.emails[0]) continue;
      // What one of two payers reads never names the other one.
      const name = split && by === 'family' && parent.id !== self?.id ? ANOTHER_PARENT : doer;
      await queueFamilyMail(tx, { kind, to: parent.emails[0], familyId, locationId: school, contactId, words: { to: parent.name.split(' ')[0], who, by: name, signIn: want.signIn, ...(split ? { pay: false } : {}) } });
    }
  };

  if (!want.signIn && !want.newsletters) {
    await tx.query(`delete from family_logins where contact_id = $1`, [contactId]);
    await audit(tx, { actor, by, action: 'login.remove', contactId, familyId, from: inWords(was), to: 'nothing', school });
    await tellPayer('login_removed');
    return null;
  }

  const email = was ? str(was.email) : lower(contact.email);
  // Counted for every new person and every time something goes back on, because each can send an invite.
  if (by === 'family' && more && email && !isMadeUpEmail(email)) await assertRateLimit(tx, {}, { ip: familyId, endpoint: 'family-login-add', limit: ADDS_A_DAY, windowSec: 86400 });
  // One of two payers does not learn here which addresses the other one uses.
  const quiet = split && by === 'family' ? new CrmError(409, 'ask_school', 'Ask the school to add this person.') : null;
  if (!was) {
    if (!email || isMadeUpEmail(email)) throw new CrmError(400, 'email_needed', 'Add an email for this person first.');
    if (parents.some(parent => parent.emails.includes(email))) throw quiet || new CrmError(409, 'already_on_account', 'This email is already a parent on this account.');
    const used = Number((await tx.query(`select count(*)::int as n from family_logins where family_id = $1`, [familyId])).rows[0]?.n) || 0;
    if (used >= FAMILY_LOGIN_MAX) throw new CrmError(409, 'too_many_people', `You can add up to ${FAMILY_LOGIN_MAX} people.`);
    if ((await tx.query(`select 1 from family_logins where family_id = $1 and email = $2`, [familyId, email])).rows[0]) {
      throw quiet || new CrmError(409, 'already_on_account', 'This email is already on this account.');
    }
  }
  if (allow && await studentElsewhere(tx, email, familyId)) {
    throw new CrmError(409, 'student_elsewhere', 'This is a student’s own sign-in on another account. It would open that whole account too. Ask them for another email.');
  }
  // The older "save the whole contact list" replaces the imported contacts, and the sign-in would go with this one.
  if (contact.added_by == null) {
    await tx.query(`update member_contacts set added_by = 'staff' where id = $1 and added_by is null`, [contactId]);
    contact.added_by = 'staff';
  }
  const newSignIn = want.signIn && !before.signIn;
  // A parent with children on two records gives the same person a sign-in to both. That is not somebody else's email.
  const own = newSignIn && (by === 'staff' || place === 'payer') ? await sameParentElsewhere(tx, familyId) : [];
  const needsStaff = !want.signIn || allow ? false : newSignIn ? await takenElsewhere(tx, email, familyId, own) : was?.needs_staff === true;
  const saved = (await tx.query(
    `insert into family_logins (contact_id, family_id, email, can_sign_in, can_manage, wants_newsletters, needs_staff, added_by, added_by_kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (contact_id) do update set can_sign_in = excluded.can_sign_in, can_manage = excluded.can_manage, wants_newsletters = excluded.wants_newsletters,
       needs_staff = excluded.needs_staff, updated_at = now(),
       first_sign_in_at = case when excluded.can_sign_in then family_logins.first_sign_in_at end,
       newsletters_confirmed_at = case when excluded.wants_newsletters then family_logins.newsletters_confirmed_at end
     returning *`,
    [contactId, familyId, email, want.signIn, want.manage, want.newsletters, needsStaff, actor.email, by],
  )).rows[0] as Row;
  await audit(tx, { actor, by, action: allow ? 'login.allow' : was ? 'login.change' : 'login.add', contactId, familyId, from: inWords(was), to: inWords(saved), school });

  const invite = { to: email, familyId, locationId: school, contactId, words: { to: str(contact.first_name), by: doer, newsletters: want.newsletters && !saved.newsletters_confirmed_at, ...(split ? { pay: false } : {}) } };
  if ((newSignIn || allow) && !needsStaff) await queueFamilyInvite(tx, { kind: 'login_invite', ...invite });
  else if (want.newsletters && !before.newsletters && !needsStaff) await queueFamilyInvite(tx, { kind: 'newsletter_invite', ...invite });
  if (newSignIn || !was) await tellPayer('login_added');
  else if (before.signIn && !want.signIn) await tellPayer('login_removed');
  return view(saved);
}

/** For a greeting or a payment: the name of an adult a parent added. Empty for anybody else, and while the switch is off. */
export async function addedPersonName(db: Sql, familyId: string | null, email: string): Promise<string> {
  return familyId && email && await familyLoginsOn(db) ? helperName(db, familyId, email) : '';
}

export async function helperName(db: Sql, familyId: string, email: string): Promise<string> {
  return fullName((await db.query(
    `select c.first_name, c.last_name from family_logins fl join member_contacts c on c.id = fl.contact_id where fl.family_id = $1 and fl.email = $2`, [familyId, lower(email)],
  )).rows[0]);
}

/** Before a contact is edited or removed by the usual contact routes. */
export async function guardContactChange(db: Sql, input: { actor: Actor; by: 'staff' | 'family'; contact: Row; body: Row | null }): Promise<void> {
  if (!await familyLoginsOn(db)) return;
  const row = (await db.query(`select email from family_logins where contact_id = $1`, [input.contact.id])).rows[0];
  if (!row || !input.body) return;
  const changesEmail = Object.prototype.hasOwnProperty.call(input.body, 'email') && lower(input.body.email) !== str(row.email);
  if (changesEmail) throw new CrmError(409, 'has_access', 'Turn off the sign-in and newsletters for this person first. Then change the email.');
  if (input.by === 'family' && !mayAdd(await placeInFamily(db, str(input.contact.family_id), input.actor.email))) {
    throw new CrmError(403, 'not_allowed', 'Ask the parent who pays to change this person.');
  }
}

/** The first page a new sign-in opens. It is their proof that the address works, and their yes to newsletters, unless they had said no. */
export async function noteFirstSignIn(pool: Sql, actor: Actor): Promise<void> {
  if (actor.viewAs || !actor.familyIds?.length || !await familyLoginsOn(pool)) return;
  await pool.query(
    `with first as (
       update family_logins set first_sign_in_at = now(), updated_at = now(),
              newsletters_confirmed_at = case when not wants_newsletters then null
                when exists (select 1 from message_choices c where c.email = $1 and c.newsletters = false) then newsletters_confirmed_at
                else coalesce(newsletters_confirmed_at, now()) end
        where email = $1 and can_sign_in and not needs_staff and first_sign_in_at is null
       returning contact_id, family_id)
     insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, new_value, changed_by_parent)
     select $1, 'guardian', 'parent', 'login.first_sign_in', 'contact', contact_id, family_id, 'familyLogin', 'signed in for the first time', true from first`,
    [lower(actor.email)],
  );
}

export function isFamilyEmailPath(method: string, parts: string[]): boolean {
  return (method === 'GET' || method === 'POST') && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'family-email';
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const button = 'display:block;width:100%;box-sizing:border-box;min-height:52px;border-radius:12px;font-size:1.05rem;font-weight:700;cursor:pointer;margin:0 0 .75rem;';

/** A whole page, because the person may have no sign-in. Nothing happens until they press a button: mail programs open links by themselves. */
function page(title: string, lines: string[], token = ''): string {
  const form = (choice: string, label: string, look: string) => `<form method="post" action="?t=${encodeURIComponent(token)}&amp;choice=${choice}"><button style="${button}${look}">${label}</button></form>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1.25rem;color:#10233f;background:#fff;line-height:1.5">
<h1 style="font-size:1.5rem">${escapeHtml(title)}</h1>${lines.map(line => `<p>${escapeHtml(line)}</p>`).join('')}${token
    ? form('yes', 'Yes, send me newsletters', 'background:#1457d9;color:#fff;border:0') + form('no', 'No, thank you', 'background:#fff;color:#1457d9;border:2px solid #1457d9') : ''}</body></html>`;
}

export async function handleFamilyEmail(input: { method: string; token: string | null; choice: string | null; pool: SqlPool; env: FamilyMailEnv }): Promise<{ status: number; body: unknown; text: string; contentType: string; headers: Record<string, string> }> {
  const answer = (status: number, text: string) => ({ status, body: undefined, text, contentType: 'text/html; charset=utf-8', headers: { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' } });
  const gone = answer(404, page('This link no longer works', ['Reply to the email it came in, and we will help.']));
  const token = readFamilyEmailToken(input.token);
  if (!token || !await familyLoginsOn(input.pool)) return gone;
  await assertRateLimit(input.pool, {}, { ip: token.contactId, endpoint: 'family-email', limit: 30, windowSec: 3600 });
  return withTx(input.pool, async tx => {
    const row = (await tx.query(`select * from family_logins where contact_id = $1 for update`, [token.contactId])).rows[0] as Row | undefined;
    if (!row || row.needs_staff || !familyEmailTokenFits(input.env, token, str(row.email))) return gone;
    if (input.method === 'GET' || (input.choice !== 'yes' && input.choice !== 'no')) {
      return answer(200, page('Would you like our newsletters?', [`We send school news to ${row.email} only if you say yes. You can stop them at any time.`], str(input.token)));
    }
    const yes = input.choice === 'yes';
    const actor = { role: 'guardian', email: str(row.email) } as Actor;
    if (yes) {
      // A "no" on a form counts for every address of that parent. It is taken back only from their main one.
      if (!await resumeNewsletters(tx, row.email, 'self')) return answer(200, page('Please ask the school', ['Newsletters were stopped before. Reply to the email this link came in, and we will help.']));
      await tx.query(`update message_choices set newsletters = true, updated_at = now(), updated_by = $1 where email = $1 and newsletters = false`, [row.email]);
      await tx.query(`update family_logins set wants_newsletters = true, newsletters_confirmed_at = now(), updated_at = now() where contact_id = $1`, [token.contactId]);
      // A yes from their own inbox takes back an earlier "stop". Never one that staff set, or an address that bounced.
      await tx.query(`delete from message_suppressions where channel = 'email' and address = $1 and reason = 'email_unsubscribe'`, [row.email]);
    } else {
      // Kept for the address and not only for this family, so turning it on again in the app does nothing.
      await tx.query(
        `insert into message_choices (email, newsletters, updated_by) values ($1, false, $1) on conflict (email) do update set newsletters = false, updated_at = now(), updated_by = excluded.updated_by`, [row.email]);
      if (!row.can_sign_in) await tx.query(`delete from family_logins where contact_id = $1`, [token.contactId]);
      await tx.query(`update family_logins set wants_newsletters = false, newsletters_confirmed_at = null, updated_at = now() where email = $1 and can_sign_in`, [row.email]);
    }
    await audit(tx, { actor, by: 'family', action: 'login.newsletters', contactId: token.contactId, familyId: str(row.family_id), from: row.newsletters_confirmed_at ? 'yes' : 'not answered', to: yes ? 'yes' : 'no', school: await familySchool(tx, str(row.family_id)) });
    return yes
      ? answer(200, page('You are on the list', ['Our newsletters will come to this email. Every one has a link to stop them.']))
      : answer(200, page('No problem', ['We will not send newsletters to this email.']));
  });
}

/** Emails staff have to look at: somebody else in the CRM already uses them. */
export async function loginsToCheck(db: Sql): Promise<Row[]> {
  if (!await familyLoginsOn(db)) return [];
  return (await db.query(
    `select fl.contact_id::text as contact_id, fl.family_id::text as family_id, fl.email, fl.created_at, fl.added_by, c.first_name, c.last_name, c.relationship,
            (select json_agg(json_build_object('id', m.id, 'name', m.first_name || ' ' || m.last_name, 'locationId', m.location_id) order by m.created_at, m.id) from members m where m.family_id = fl.family_id) as students,
            (select json_agg(distinct jsonb_build_object('id', m.id, 'name', m.first_name || ' ' || m.last_name, 'locationId', m.location_id))
               from members m where lower(btrim(m.email)) = fl.email
                 or m.family_id in (select gf.family_id from guardian_families gf join guardians g on g.id = gf.guardian_id
                                     where gf.family_id <> fl.family_id and fl.email in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2))))
                 or m.family_id in (select o.family_id from family_logins o where o.email = fl.email and o.family_id <> fl.family_id)) as also
       from family_logins fl join member_contacts c on c.id = fl.contact_id join families f on f.id = fl.family_id
      where fl.needs_staff and f.archived_at is null order by fl.created_at limit 200`,
  )).rows as Row[];
}
