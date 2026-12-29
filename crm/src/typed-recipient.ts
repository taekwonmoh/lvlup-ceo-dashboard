/**
 * "Send to a number or address": one phone number or email address that staff type.
 *
 * POST /v1/messages/send  { channel, subject?, body, sendId, typed, locationId, confirm? }
 *
 * This is a power the desk did not have: every other message goes to a contact that is on file.
 * So it is off until `message_typed_recipient` is on (migration 286), and then only a school lead
 * or an owner may use it. One recipient at a time, never a list.
 *
 * What is typed is checked for shape here: a US mobile number, or an email address. It is then one
 * recipient on the usual send path (staff-messages.ts), so the opt-out and suppression lists, quiet
 * hours, test mode, the school's own sender and the review step all apply. `locationId` is the school
 * it is sent from, one this login has.
 *
 * When the number or address is on file, the message is kept with that student or lead, and a name
 * tag fills in from them. A person at a school this login does not have is linked but not named.
 * The log row keeps the words exactly as typed and the login that sent them (`payload.typed`,
 * `payload.by`).
 */
import { assertLocationId } from './automations.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { toE164 } from './automation-run.ts';
import { isMadeUpEmail, isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import type { MergePerson } from './message-merge.ts';
import { canCancelClass } from './owner-rules.ts';
import type { Sql } from './query.ts';

/** The id the review and the results carry for the typed recipient. Not a student's id. */
export const TYPED_ID = 'typed';
export const TYPED_REFUSED = 'Only a school lead or an owner can send to a typed number or address.';

/** Who a typed number or address belongs to, when it is on file. `name` is empty for a school this login does not have. */
export type TypedMatch = { kind: 'student' | 'lead'; memberId: string | null; leadId: string | null; locationId: string; name: string; contact: string; relation: string };

export type TypedRecipient = {
  /** Exactly what staff typed, trimmed. */
  raw: string;
  /** What it is sent to: +1 and ten digits, or the address in lower case. */
  address: string;
  locationId: string;
  by: string;
  match: TypedMatch | null;
  person: MergePerson;
};

/** A school lead with a role somebody gave them, or an owner. The same people who cancel a class. */
export function canSendTyped(actor: Actor): boolean {
  return canCancelClass(actor);
}

/** The typed words as an address, or why not. Says nothing about who it belongs to. */
export function readTyped(value: unknown, channel: 'email' | 'sms'): { raw: string; address: string } {
  const raw = String(value ?? '').trim();
  if (!raw) throw new CrmError(400, 'bad_typed', channel === 'sms' ? 'Type a mobile number first.' : 'Type an email address first.');
  if (raw.length > 120 || /[\r\n,;]/.test(raw)) throw new CrmError(400, 'bad_typed', 'Type one number or address at a time.');
  if (channel === 'sms') {
    if (raw.includes('@')) throw new CrmError(400, 'bad_typed', 'That is an email address. Choose Email, or type a mobile number.');
    const address = /^[\d\s().+-]+$/.test(raw) ? toE164(raw) : null;
    // A US number: the area code and the next three digits never start with 0 or 1.
    if (!address || !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(address)) throw new CrmError(400, 'bad_typed', 'That does not look like a mobile number. Type all ten digits.');
    return { raw, address };
  }
  if (/^[\d\s().+-]+$/.test(raw)) throw new CrmError(400, 'bad_typed', 'That is a phone number. Choose Text, or type an email address.');
  if (!isValidEmail(raw) || isMadeUpEmail(raw) || /\s/.test(raw)) throw new CrmError(400, 'bad_typed', 'That does not look like an email address. Check it and try again.');
  return { raw, address: raw.toLowerCase() };
}

const digits = (column: string) => `right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), 10)`;
const NAME = (row: string) => `nullif(btrim(concat_ws(' ', coalesce(nullif(btrim(${row}.preferred_name), ''), ${row}.first_name), ${row}.last_name)), '')`;

/**
 * The student or lead this number or address is on file for. A student who trains comes before one
 * who left, the school it is sent from before another school, and a family on file before a lead.
 */
export async function matchTyped(pool: Sql, actor: Actor, channel: 'email' | 'sms', address: string, locationId: string): Promise<{ match: TypedMatch; person: MergePerson | null } | null> {
  const sms = channel === 'sms';
  const key = sms ? address.replace(/\D/g, '').slice(-10) : address;
  const on = (columns: string[]) => columns.map(column => `${sms ? digits(column) : `lower(btrim(${column}))`} = $1`).join(' or ');
  const student = (await pool.query(
    `with hits as (
       select gf.family_id, null::uuid as member_id, concat_ws(' ', g.first_name, g.last_name) as contact,
              coalesce(nullif(btrim(g.relationship), ''), 'Parent') as relation, 0 as rank
         from guardians g join guardian_families gf on gf.guardian_id = g.id
        where ${on(sms ? ['g.phone', 'g.phone_2'] : ['g.email', 'g.secondary_email', 'g.email_2'])}
       union all
       select c.family_id, c.member_id, concat_ws(' ', c.first_name, c.last_name), coalesce(nullif(btrim(c.relationship), ''), 'Contact'), 1
         from member_contacts c where ${on([sms ? 'c.phone' : 'c.email'])}
       ${sms ? '' : `union all
       select m.family_id, m.id, concat_ws(' ', m.first_name, m.last_name), 'Student', 2 from members m where ${on(['m.email'])}`}
     )
     select m.id, m.location_id, ${NAME('m')} as name, m.first_name, m.preferred_name, m.last_name, h.contact, h.relation,
            coalesce((select g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id
                       where gf.family_id = m.family_id order by case gf.role when 'payer' then 0 else 1 end, g.created_at limit 1), f.display_name) as family_last
       from hits h
       join members m on m.family_id = h.family_id and (h.member_id is null or m.id = h.member_id)
       left join families f on f.id = m.family_id
      order by (m.status::text not in ('cancelled', 'inactive')) desc, (m.location_id = $2) desc, (m.status = 'active') desc, h.rank, m.created_at, m.id
      limit 1`,
    [key, locationId],
  )).rows[0];
  if (student) {
    const seen = canSeeLocation(actor, String(student.location_id));
    const name = String(student.name || 'Student');
    return {
      match: {
        kind: 'student', memberId: String(student.id), leadId: null, locationId: String(student.location_id),
        name: seen ? name : '', contact: seen ? String(student.contact || '').trim() : '', relation: seen ? String(student.relation || '') : '',
      },
      person: seen ? { id: String(student.id), first: String(student.first_name || ''), preferred: String(student.preferred_name || ''), last: String(student.last_name || ''), familyLast: String(student.family_last || ''), name } : null,
    };
  }
  const lead = (await pool.query(
    `select l.id, l.location_id,
            nullif(btrim(coalesce(nullif(btrim(concat_ws(' ', l.first_name, l.last_name)), ''), nullif(btrim(l.child_name), ''), l.guardian_name, '')), '') as name,
            coalesce(nullif(btrim(l.first_name), ''), split_part(btrim(coalesce(l.child_name, '')), ' ', 1)) as first_name,
            coalesce(nullif(btrim(l.last_name), ''), nullif(btrim(l.guardian_last_name), '')) as last_name,
            coalesce(nullif(btrim(concat_ws(' ', l.guardian_first_name, l.guardian_last_name)), ''), l.guardian_name, '') as contact
       from leads l
      where l.converted_member_id is null and l.pipeline_status in ('new', 'trial_booked', 'trial_attended')
        and (${sms ? `${digits('l.phone')} = $1` : `lower(btrim(l.email)) = $1 or lower(btrim(l.secondary_email)) = $1`})
      order by (l.location_id = $2) desc, l.created_at desc limit 1`,
    [key, locationId],
  )).rows[0];
  if (!lead) return null;
  const seen = canSeeLocation(actor, String(lead.location_id));
  const name = String(lead.name || 'Lead');
  return {
    match: {
      kind: 'lead', memberId: null, leadId: String(lead.id), locationId: String(lead.location_id),
      name: seen ? name : '', contact: seen ? String(lead.contact || '').trim() : '', relation: seen ? 'Parent' : '',
    },
    person: seen ? { id: String(lead.id), first: String(lead.first_name || ''), preferred: '', last: String(lead.last_name || ''), familyLast: String(lead.last_name || ''), name } : null,
  };
}

/** Checks the switch, the login, the school and the shape, then says who the typed address belongs to. */
export async function typedRecipient(pool: Sql, actor: Actor, body: Record<string, unknown>, channel: 'email' | 'sms'): Promise<TypedRecipient> {
  if (!await featureOn(pool, 'message_typed_recipient')) throw new CrmError(409, 'typed_off', 'Sending to a typed number or address is turned off.');
  if (!canSendTyped(actor)) throw new CrmError(403, 'lead_only', TYPED_REFUSED);
  if (Array.isArray(body.memberIds) && body.memberIds.length) throw new CrmError(400, 'typed_alone', 'A typed number or address is sent by itself. Take the other recipients out first.');
  const school = String(body.locationId ?? '').trim();
  if (!school) throw new CrmError(400, 'bad_location', 'Choose the school this is sent from.');
  const locationId = assertLocationId(school);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const { raw, address } = readTyped(body.typed, channel);
  const found = await matchTyped(pool, actor, channel, address, locationId);
  // Nobody on file: a name tag has no name to fill in, so the review holds the message back and says so.
  return { raw, address, locationId, by: actor.email, match: found?.match ?? null, person: found?.person || { id: TYPED_ID, name: raw } };
}

/** One plain line for the review: who this is, or that nobody on file has it. */
export function typedMatchLine(typed: TypedRecipient, channel: 'email' | 'sms'): string {
  const what = channel === 'sms' ? 'number' : 'address';
  const match = typed.match;
  if (!match) return `This ${what} is not on file for anyone. Check it before you send.`;
  if (!match.name) return `This ${what} is on file at a school your login does not have.`;
  if (match.kind === 'lead') return `This ${what} is on file for the lead ${match.name}${match.contact && match.contact !== match.name ? ` (${match.contact})` : ''}.`;
  if (match.relation === 'Student') return `This ${what} is on file for the student ${match.name}.`;
  return `This ${what} is on file for ${match.contact || 'a contact'}, ${match.relation ? match.relation.toLowerCase() : 'contact'} of ${match.name}.`;
}
