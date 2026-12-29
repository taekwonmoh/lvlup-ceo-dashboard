/**
 * Leads that may be the same person, and merging them.
 *
 * GET /v1/leads/duplicates only reads. It groups open leads that share an email, a phone, or a
 * student name together with a parent name, across the schools of one side, and says why.
 *
 * POST /v1/leads/merge is behind the switch `lead_merge`, which starts off, and is for an owner
 * or a school lead and nobody else (the owner's answer of Dec 29, 2026). An `ops` login, the front
 * desk and a login nobody gave a role are refused, as they are for canceling a class. It keeps one
 * lead and moves the notes, first classes, event sign-ups, website requests, tags, waivers and
 * messages of the others onto it: the logged ones, and the texts and emails kept with a lead by
 * migration 286 (outbound_message_log.lead_id and inbound_messages.lead_id). Nothing
 * is deleted: the other lead stays, marked as merged into the one that was kept, with who did it
 * and when, and the audit log has both sides. A lead that enrolled is never merged, so a lead
 * never becomes part of a member here. A lead with a credit, a payment or a party on it is
 * refused, because money is not moved by this page.
 *
 * There is no undo. The audit row of the lead that was merged away names every message that moved
 * (`sentIds`, `receivedIds`), so a person can put them back by hand.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { syncLead } from './first-class.ts';
import { leadScope, staffOf } from './lead-lists.ts';
import { isLeadId, leadSideOf, seesContact } from './lead-profile.ts';
import { sourceLabel } from './lead-source.ts';
import { leadNames, stageLabel, stageSql } from './lead-stage.ts';
import { leadColumns, leadSwitch } from './lead-switch.ts';
import { canCancelClass } from './owner-rules.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';

type Result = { status: number; body: Record<string, unknown> };
type Row = Record<string, any>;

const letters = (value: string) => value.toLowerCase().replace(/[^\p{L}]+/gu, '');
const WHY = { email: 'Same email', phone: 'Same phone', names: 'Same student and parent' } as const;
type Why = keyof typeof WHY;
const MOST_GROUPS = 100;
const MOST_LEADS = 6000;
export const MERGE_REFUSED = 'Only a school lead or an owner can merge leads.';

/**
 * An owner, or a school lead with a role somebody gave them. The same people who cancel a class and
 * who send to a typed number or address. A manager of the office (`ops`) and the front desk are not.
 */
export function canMergeLeads(actor: Actor): boolean {
  return canCancelClass(actor);
}

/**
 * The two columns of migration 286 that keep a text or an email with a lead. They can be missing on a
 * database from before 286. The question never fails, so it can be asked inside the merge.
 */
async function messageLeadColumns(db: Pick<Sql, 'query'>): Promise<{ sent: boolean; received: boolean }> {
  const rows = (await db.query(
    `select table_name from information_schema.columns
      where table_schema = current_schema() and column_name = 'lead_id' and table_name in ('outbound_message_log', 'inbound_messages')`)).rows;
  const has = (table: string) => rows.some(row => String(row.table_name) === table);
  return { sent: has('outbound_message_log'), received: has('inbound_messages') };
}

/** GET /v1/leads/duplicates */
export async function possibleDuplicates(pool: SqlPool, actorIn: Actor | null, search: URLSearchParams): Promise<Result> {
  const actor = staffOf(actorIn);
  if (!seesContact(actor)) throw new CrmError(403, 'forbidden', 'Your login cannot open this list.');
  const scope = leadScope(actor, search);
  const has = await leadColumns(pool);
  const rows = (await pool.query(
    `select l.id, l.location_id, loc.name as school, ${stageSql('l')} as stage, l.first_name, l.last_name, l.child_name,
            l.guardian_name, l.guardian_first_name, l.guardian_last_name, l.source, l.created_at,
            lower(btrim(coalesce(l.email, ''))) as email, l.phone, right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) as digits,
            (select count(*)::int from member_notes n where n.lead_id = l.id) as notes,
            (select count(*)::int from bookings b where b.lead_id = l.id and b.kind = 'trial' and b.status in ('booked', 'waitlist')) as classes
       from leads l join locations loc on loc.id = l.location_id
      where l.location_id = any($1::text[])
        and l.pipeline_status in ('new', 'trial_booked', 'trial_attended') and l.converted_member_id is null${has ? ' and l.merged_into_id is null' : ''}
      order by l.created_at, l.id
      limit ${MOST_LEADS + 1}`,
    [scope.all],
  )).rows as Row[];
  const tooMany = rows.length > MOST_LEADS;
  const leads = rows.slice(0, MOST_LEADS);

  // Every lead starts alone. Two leads with one key are joined, and the group remembers each reason.
  const parent = leads.map((_, at) => at);
  const find = (at: number): number => { while (parent[at] !== at) { parent[at] = parent[parent[at]]; at = parent[at]; } return at; };
  const firstWith = new Map<string, number>();
  const whyOf = new Map<number, Set<Why>>();
  const link = (key: string, at: number, why: Why) => {
    const seen = firstWith.get(key);
    if (seen === undefined) { firstWith.set(key, at); return; }
    const a = find(seen);
    const b = find(at);
    const reasons = new Set<Why>([...(whyOf.get(a) || []), ...(whyOf.get(b) || []), why]);
    if (a !== b) parent[b] = a;
    whyOf.delete(b);
    whyOf.set(a, reasons);
  };
  const named = leads.map(row => leadNames(row));
  leads.forEach((row, at) => {
    if (row.email) link('e:' + row.email, at, 'email');
    if (String(row.digits || '').length === 10) link('p:' + row.digits, at, 'phone');
    const student = letters(named[at].student);
    const adult = letters(named[at].parent);
    if (student && adult) link('n:' + student + '|' + adult, at, 'names');
  });
  const groups = new Map<number, number[]>();
  leads.forEach((_, at) => { const root = find(at); if (whyOf.has(root)) groups.set(root, [...(groups.get(root) || []), at]); });

  const asked = search.get('locationId') && search.get('locationId') !== 'all' ? scope.schools : null;
  const out = [...groups.entries()]
    .map(([root, members]) => {
      const students = new Set(members.map(at => letters(named[at].student)).filter(Boolean));
      return {
        key: String(leads[members[0]].id),
        why: (['names', 'email', 'phone'] as Why[]).filter(why => whyOf.get(root)!.has(why)).map(why => WHY[why]),
        // One parent who asked for two children has one email and two leads. Those are not duplicates.
        otherNames: students.size > 1,
        schools: [...new Set(members.map(at => String(leads[at].location_id)))],
        leads: members.map(at => {
          const row = leads[at];
          return {
            id: String(row.id), name: named[at].student || named[at].parent || 'No name yet', parent: named[at].student ? named[at].parent : '', unnamed: named[at].unnamed,
            locationId: String(row.location_id), school: String(row.school || ''), stage: String(row.stage), stageLabel: stageLabel(row.stage),
            sourceLabel: sourceLabel(row.source), created: new Date(row.created_at).toISOString().slice(0, 10),
            email: String(row.email || ''), phone: String(row.phone || ''), notes: Number(row.notes) || 0, classes: Number(row.classes) || 0,
          };
        }),
      };
    })
    .filter(group => !asked || group.schools.some(id => asked.includes(id)))
    // The surest first: one student name in the group, then the bigger group.
    .sort((a, b) => Number(a.otherNames) - Number(b.otherNames) || b.leads.length - a.leads.length || a.key.localeCompare(b.key));
  return { status: 200, body: {
    groups: out.slice(0, MOST_GROUPS),
    total: out.length,
    more: out.length > MOST_GROUPS || tooMany,
    side: scope.side,
    canMerge: has && canMergeLeads(actor) && await leadSwitch(pool, 'lead_merge'),
  } };
}

const MONEY_TABLES: Array<[string, string]> = [
  ['intro_credits', 'lead_id'], ['conversion_enrollments', 'lead_id'], ['enrollment_requests', 'lead_id'], ['referrals', 'referred_lead_id'],
  ['parties', 'lead_id'], ['party_bookings', 'lead_id'],
];

async function countOf(db: Pick<Sql, 'query'>, sql: string, params: unknown[]): Promise<number> {
  return Number((await db.query(sql, params)).rowCount) || 0;
}

/** POST /v1/leads/merge { keepId, mergeIds } */
export async function mergeLeads(pool: SqlPool, actorIn: Actor | null, body: Record<string, unknown>, search: URLSearchParams): Promise<Result> {
  const actor = staffOf(actorIn);
  if (!canMergeLeads(actor)) throw new CrmError(403, 'lead_only', MERGE_REFUSED);
  if (!await leadColumns(pool) || !await leadSwitch(pool, 'lead_merge')) throw new CrmError(409, 'lead_merge_off', 'Merging leads is turned off, so nothing was changed.');
  const scope = leadScope(actor, search);
  const keepId = String(body.keepId ?? '');
  const mergeIds = [...new Set((Array.isArray(body.mergeIds) ? body.mergeIds : []).map(String))];
  if (!isLeadId(keepId) || !mergeIds.length || mergeIds.length > 10 || mergeIds.some(id => !isLeadId(id)) || mergeIds.includes(keepId)) {
    throw new CrmError(400, 'bad_merge', 'Pick the lead to keep and at least one other lead.');
  }
  const done = await withTx(pool, async db => {
    const ids = [keepId, ...mergeIds].sort();
    const rows = (await db.query(`select * from leads where id = any($1::uuid[]) order by id for update`, [ids])).rows as Row[];
    const keep = rows.find(row => String(row.id) === keepId);
    const others = mergeIds.map(id => rows.find(row => String(row.id) === id));
    // A lead at a school this login cannot see is the same as no lead.
    if (!keep || others.some(row => !row) || rows.some(row => !canSeeLocation(actor, String(row.location_id)))) throw new CrmError(404, 'not_found', 'Not found.');
    const side = leadSideOf(String(keep.location_id));
    if ((scope.side && scope.side !== side) || rows.some(row => leadSideOf(String(row.location_id)) !== side)) {
      throw new CrmError(400, 'bad_side', 'LVLUP leads and Go Ninja leads are never merged together.');
    }
    if (rows.some(row => row.merged_into_id)) throw new CrmError(409, 'lead_merged', 'One of these leads was already merged. Open the list again.');
    if (rows.some(row => row.converted_member_id || row.pipeline_status === 'converted')) {
      throw new CrmError(409, 'lead_enrolled', 'One of these leads already enrolled. A student is never merged here.');
    }
    for (const other of others as Row[]) {
      for (const [table, column] of MONEY_TABLES) {
        if ((await db.query(`select 1 from ${table} where ${column} = $1 limit 1`, [other.id])).rowCount) {
          throw new CrmError(409, 'lead_has_money', 'One of these leads has a credit, a payment or a party on it, so it cannot be merged here.');
        }
      }
    }
    const moved = { notes: 0, classes: 0, classesLeft: 0, visits: 0, events: 0, requests: 0, tags: 0, waivers: 0, messages: 0, sent: 0, received: 0 };
    const filled: string[] = [];
    const kept286 = await messageLeadColumns(db);
    for (const other of others as Row[]) {
      const pair = [keepId, other.id];
      moved.notes += await countOf(db, `update member_notes set lead_id = $1 where lead_id = $2`, pair);
      // The same class on both leads: the kept lead already has its place, so that booking stays where it is.
      moved.classes += await countOf(db,
        `update bookings b set lead_id = $1 where b.lead_id = $2
            and not (b.status in ('booked', 'waitlist') and exists (select 1 from bookings k where k.lead_id = $1 and k.session_id = b.session_id and k.status in ('booked', 'waitlist')))`, pair);
      moved.classesLeft += Number((await db.query(`select count(*)::int as n from bookings where lead_id = $1`, [other.id])).rows[0].n);
      moved.visits += await countOf(db,
        `update attendance a set lead_id = $1 where a.lead_id = $2
            and not exists (select 1 from attendance k where k.lead_id = $1 and k.session_id is not distinct from a.session_id)`, pair);
      moved.events += await countOf(db, `update event_registrations set lead_id = $1 where lead_id = $2`, pair);
      moved.requests += await countOf(db, `update web_requests set lead_id = $1 where lead_id = $2`, pair);
      await db.query(`update first_class_requests set lead_ids = array_replace(lead_ids, $2::uuid, $1::uuid) where $2::uuid = any(lead_ids)`, pair);
      moved.tags += await countOf(db,
        `update entity_tags t set lead_id = $1 where t.lead_id = $2 and not exists (select 1 from entity_tags k where k.lead_id = $1 and k.tag_id = t.tag_id)`, pair);
      moved.waivers += await countOf(db, `update lead_waivers set lead_id = $1 where lead_id = $2`, pair);
      moved.messages += await countOf(db, `update communication_log set lead_id = $1 where lead_id = $2`, pair);
      // The texts and emails kept with the lead (migration 286) go with it, in this same transaction: the
      // kept lead's messages then show everything, and none is left on a lead nobody opens. Whether the
      // switch message_leads is on now does not matter. A row written while it was on is moved.
      const sentIds = kept286.sent
        ? (await db.query(`update outbound_message_log set lead_id = $1 where lead_id = $2 returning id`, pair)).rows.map(row => String(row.id)) : [];
      const receivedIds = kept286.received
        ? (await db.query(`update inbound_messages set lead_id = $1 where lead_id = $2 returning id`, pair)).rows.map(row => String(row.id)) : [];
      moved.sent += sentIds.length;
      moved.received += receivedIds.length;
      // The next copy from GymDesk finds the kept lead under the old number, and does not make the merged one again.
      await db.query(`update external_ids set entity_id = $1 where entity_type = 'lead' and entity_id = $2`, pair);

      // What the kept lead does not know yet comes over. Nothing it knows is replaced.
      const blank = (value: unknown) => String(value ?? '').trim() === '';
      const take = async (column: string) => {
        if (!blank(keep[column]) || blank(other[column])) return;
        await db.query(`update leads set ${column} = $2 where id = $1`, [keepId, other[column]]);
        keep[column] = other[column];
        if (!filled.includes(column)) filled.push(column);
      };
      for (const column of ['phone', 'email', 'birth_date', 'child_age', 'guardian_first_name', 'guardian_last_name']) await take(column);
      if (blank(keep.guardian_name) || /^website signup$/i.test(String(keep.guardian_name).trim())) { keep.guardian_name = ''; await take('guardian_name'); }
      if (leadNames(keep).unnamed && !leadNames(other).unnamed) {
        for (const column of ['first_name', 'last_name', 'child_name']) {
          if (blank(other[column])) continue;
          await db.query(`update leads set ${column} = $2 where id = $1`, [keepId, other[column]]);
          keep[column] = other[column];
          if (!filled.includes(column)) filled.push(column);
        }
      }
      // A second email of the family is kept as the second email.
      const otherEmail = String(other.email || '').trim().toLowerCase();
      if (otherEmail && otherEmail !== String(keep.email || '').trim().toLowerCase() && blank(keep.secondary_email)) {
        await db.query(`update leads set secondary_email = $2 where id = $1`, [keepId, otherEmail]);
        keep.secondary_email = otherEmail;
        if (!filled.includes('secondary_email')) filled.push('secondary_email');
      }

      await db.query(
        `update leads set merged_into_id = $1, merged_at = now(), merged_by = $3, pipeline_status = 'lost', status = 'cold' where id = $2`,
        [keepId, other.id, actor.email],
      );
      await db.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'lead_merged_away', 'lead', $2, $3, $4::jsonb)`,
        // The first 500 of each are named, so the move can be put back by hand. The counts are whole.
        [actor.email, other.id, other.location_id, JSON.stringify({
          into: keepId, stageBefore: other.pipeline_status,
          sent: sentIds.length, received: receivedIds.length, sentIds: sentIds.slice(0, 500), receivedIds: receivedIds.slice(0, 500),
        })],
      );
    }
    // The kept lead's stage follows the first classes it has now.
    await syncLead(db, keepId);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'lead_merged', 'lead', $2, $3, $4::jsonb)`,
      [actor.email, keepId, keep.location_id, JSON.stringify({ merged: mergeIds, moved, filled })],
    );
    return { moved };
  });
  return { status: 200, body: { ok: true, keptId: keepId, merged: mergeIds, moved: done.moved } };
}
