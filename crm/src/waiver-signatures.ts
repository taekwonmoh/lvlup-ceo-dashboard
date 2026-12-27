/**
 * Every place a signed membership waiver can be, read as one list. The booking check and the
 * missing-waiver list both use it, so they cannot disagree.
 *
 * Signatures taken here name the exact version signed. Paper and GymDesk waivers do not, so
 * they count as the first version of the school's membership waiver: signed, but before the
 * current wording. Whether that is good enough is the owner's setting, not this file's.
 */
import { brandForLocation } from './events.ts';
import type { Sql } from './query.ts';

export type StoredSignature = {
  memberId: string;
  templateCode: string;
  versionId: string;
  versionNumber: number;
  /** YYYY-MM-DD, or null when an imported file has no date. */
  signedOn: string | null;
  /** The signed copy's id when it can be opened here. */
  recordId: string | null;
};

// A filed label that names one of these is not a membership waiver.
const OTHER_KIND = /trial|guest|party|event|camp|tournament|photo|media/i;

export async function loadMembershipSignatures(
  db: Sql,
  versions: Array<{ templateCode: string; versionId: string; versionNumber: number; locationId?: string | null }>,
  memberId: string | null = null,
): Promise<StoredSignature[]> {
  const rows = (await db.query(
    `select s.*, m.location_id
       from (
         select subject_id, template_code, version_id, version_number, (signed_at at time zone 'America/Chicago')::date::text as signed_on, null::text as record_id
           from waiver_signatures where subject_kind = 'membership'
         union all
         select subject_id, template_code, version_id, version_number, (signed_at at time zone 'America/Chicago')::date::text, id
           from waiver_signed_records where subject_kind = 'membership'
         union all
         select member_id::text, template_code, null, null, signed_on::text, null from imported_waiver_documents
         union all
         select member_id::text, coalesce(nullif(template_code, ''), label), null, null, signed_on::text, null from member_waiver_imports
         union all
         select member_id::text, waiver_version, null, null, signed_on::text, null from waivers
         union all
         select member_id::text, title, null, null, signed_on::text, null from member_documents
          where kind = 'waiver' and signed_on is not null
       ) s join members m on m.id::text = s.subject_id
      where $1::text is null or s.subject_id = $1`,
    [memberId],
  )).rows;
  const first = new Map<string, { versionId: string; versionNumber: number }>();
  for (const v of versions) {
    if (v.locationId) continue;
    const have = first.get(v.templateCode);
    if (!have || v.versionNumber < have.versionNumber) first.set(v.templateCode, v);
  }
  const out: StoredSignature[] = [];
  for (const row of rows) {
    const base = {
      memberId: String(row.subject_id),
      signedOn: row.signed_on == null ? null : String(row.signed_on),
      recordId: row.record_id == null ? null : String(row.record_id),
    };
    const label = String(row.template_code || '');
    if (row.version_number != null) {
      out.push({ ...base, templateCode: label, versionId: String(row.version_id), versionNumber: Number(row.version_number) });
      continue;
    }
    if (!first.has(label) && OTHER_KIND.test(label)) continue;
    const code = first.has(label) ? label : brandForLocation(String(row.location_id)) === 'goninja' ? 'goninja_membership' : 'lvlup_membership';
    const version = first.get(code);
    if (version) out.push({ ...base, templateCode: code, versionId: version.versionId, versionNumber: version.versionNumber });
  }
  return out;
}
