/**
 * Staff correct a parent's own name, phone, or email.
 *
 * PATCH /v1/desk/members/:id/guardians/:guardianId
 *
 * A parent signs in with their email, and either email on file opens the family's
 * account. So any staff login can fix a phone number, but only an owner or a school
 * lead can change a name or an email. Nothing is sent.
 */
import { toE164 } from './automation-run.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { isLoginElsewhere } from './family-logins.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { moveReceiptChoice } from './tuition-receipts.ts';

type Row = Record<string, unknown>;

const COLUMN: Record<string, string> = {
  firstName: 'first_name',
  lastName: 'last_name',
  relationship: 'relationship',
  phone: 'phone',
  phone2: 'phone_2',
  email: 'email',
  secondaryEmail: 'secondary_email',
  email2: 'email_2',
};
const LEAD_ONLY = ['firstName', 'lastName', 'email', 'secondaryEmail', 'email2'];
const SELECT = 'id, first_name, last_name, relationship, phone, phone_2, email, secondary_email, email_2';

const str = (value: unknown) => String(value ?? '').trim();

export function isGuardianEditPath(method: string, parts: string[]): boolean {
  return method === 'PATCH' && parts.length === 6 && parts[0] === 'v1' && parts[1] === 'desk'
    && parts[2] === 'members' && parts[4] === 'guardians';
}

function isLead(actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  const role = platformRoleOf(actor);
  return role === 'owner' || role === 'school_lead';
}

function readValue(field: string, raw: unknown): string | null {
  const text = str(raw).replace(/\s+/g, ' ');
  if (field === 'phone' || field === 'phone2') {
    if (!text) return null;
    const phone = toE164(text);
    if (!phone) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
    return phone;
  }
  if (field === 'email' || field === 'secondaryEmail' || field === 'email2') {
    const email = text.toLowerCase();
    if (!email && field !== 'email') return null;
    if (!isValidEmail(email) || email.length > 200) throw new CrmError(400, 'bad_email', 'Enter a valid email address.');
    return email;
  }
  if (text.length > 80) throw new CrmError(400, 'bad_name', 'Keep names under 80 characters.');
  if (field === 'firstName' && !text) throw new CrmError(400, 'bad_name', 'Add a first name.');
  return text || null;
}

function view(row: Row) {
  return {
    id: str(row.id),
    firstName: str(row.first_name),
    lastName: str(row.last_name),
    relationship: str(row.relationship),
    phone: str(row.phone),
    phone2: str(row.phone_2),
    email: str(row.email),
    secondaryEmail: str(row.secondary_email),
    email2: str(row.email_2),
  };
}

export async function handleGuardianEdit(input: {
  parts: string[];
  actor: Actor | null;
  body: Row;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const { parts, actor, body, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const memberId = parts[3];
  const guardianId = parts[5];
  if (!isUuid(memberId) || !isUuid(guardianId)) throw new CrmError(404, 'not_found', 'Not found.');

  return withTx(pool, async (tx: Sql) => {
    const member = (await tx.query('select family_id, location_id from members where id = $1', [memberId])).rows[0] as Row | undefined;
    if (!member || !canSeeLocation(actor, str(member.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
    const before = (await tx.query(
      `select ${SELECT} from guardians
        where id = $1 and exists (select 1 from guardian_families gf where gf.guardian_id = guardians.id and gf.family_id = $2)
        for update`,
      [guardianId, member.family_id],
    )).rows[0] as Row | undefined;
    if (!before) throw new CrmError(404, 'not_found', 'Not found.');

    const changed: { field: string; from: string; to: string | null }[] = [];
    for (const field of Object.keys(COLUMN)) {
      if (!Object.hasOwn(body, field)) continue;
      const to = readValue(field, body[field]);
      const from = str(before[COLUMN[field]]);
      if ((to ?? '') !== from) changed.push({ field, from, to });
    }
    if (!changed.length) return { status: 200, body: { saved: true, changedFields: [], guardian: view(before) } };
    if (!isLead(actor) && changed.some(row => LEAD_ONLY.includes(row.field))) {
      throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can change a parent’s name or email, because the email is how they sign in.');
    }
    const logins = changed.filter(row => row.field === 'email' || row.field === 'secondaryEmail' || row.field === 'email2').map(row => row.to).filter(Boolean);
    if (logins.length) {
      const taken = await tx.query(
        'select 1 from guardians where id <> $1 and (lower(email) = any($2::text[]) or lower(secondary_email) = any($2::text[])) limit 1',
        [guardianId, logins],
      );
      if (taken.rowCount) throw new CrmError(409, 'email_in_use', 'Another parent already uses that email.');
      // One given a sign-in on another family. On this parent it would open both.
      for (const email of logins) {
        if (await isLoginElsewhere(tx, email!, str(member.family_id))) throw new CrmError(409, 'email_in_use', 'Somebody on another family account already signs in with that email.');
      }
    }
    const sets = changed.map((row, i) => `${COLUMN[row.field]} = $${i + 2}`).join(', ');
    const saved = (await tx.query(
      `update guardians set ${sets} where id = $1 returning ${SELECT}`,
      [guardianId, ...changed.map(row => row.to)],
    )).rows[0] as Row;
    const moved = changed.find(row => row.field === 'email');
    if (moved?.from && moved.to) await moveReceiptChoice(tx, moved.from, moved.to);
    for (const row of changed) {
      await tx.query(
        `insert into profile_audit
           (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
         values ($1, $2, 'staff', 'guardian.edit', 'guardian', $3, $4, $5, $6, $7, false, $8)`,
        [actor.email, actor.role, guardianId, member.family_id, row.field, row.from || null, row.to, member.location_id],
      );
    }
    return { status: 200, body: { saved: true, changedFields: changed.map(row => row.field), guardian: view(saved) } };
  });
}
