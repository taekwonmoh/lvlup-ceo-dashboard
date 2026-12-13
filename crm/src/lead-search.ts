/**
 * Staff lookup for the Enroll sheet (New membership and Free trial class).
 * Name, school, source, stage, and family or guardian name only.
 * No phone and no email. Location grants follow the same rules as member search.
 * Website, Meta, and Google leads are rows on `leads` (their source column).
 * The growth-desk `lead_pipeline` board is included when its person key matches.
 */
import { assertStaff, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { memberSearchLocations } from './member-search.ts';

const SEARCH_LIMIT = 10;
const OPEN_LEAD_STATUS = ['new', 'trial_booked', 'trial_attended'];
const OPEN_PIPELINE_STAGE = ['new', 'booked', 'showed', 'noshow'];

export type LeadSearchHit = {
  id: string;
  name: string;
  familyName: string;
  guardianName: string;
  locationId: string;
  source: string;
  stage: string;
};

export function leadSearchLocations(actor: Actor): string[] {
  return memberSearchLocations(actor);
}

function clampLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SEARCH_LIMIT;
  return Math.min(SEARCH_LIMIT, Math.floor(n));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => '\\' + ch);
}

function sourceLabel(source: string | null): string {
  const raw = String(source || '').trim();
  const low = raw.toLowerCase();
  if (!low) return 'Lead';
  if (low === 'meta_ad' || low === 'meta' || low === 'facebook') return 'Meta ad';
  if (low === 'google_ad' || low === 'google' || low === 'google_ads') return 'Google ad';
  if (
    low === 'lvlupma.com'
    || low === 'website'
    || low === 'website_form'
    || low === 'join_page'
    || low.startsWith('form:')
    || low.startsWith('web')
  ) return 'Website';
  return raw;
}

function stageLabel(stage: string | null): string {
  const key = String(stage || '').trim().toLowerCase();
  const labels: Record<string, string> = {
    new: 'New',
    trial_booked: 'Trial booked',
    trial_attended: 'Trial attended',
    booked: 'Booked',
    showed: 'Showed',
    noshow: 'No show',
  };
  return labels[key] || (key ? key : 'New');
}

function hitFromRow(row: Record<string, unknown>): LeadSearchHit | null {
  const first = row.first_name == null ? '' : String(row.first_name).trim();
  const last = row.last_name == null ? '' : String(row.last_name).trim();
  const child = row.child_name == null ? '' : String(row.child_name).trim();
  const guardian = row.guardian_name == null ? '' : String(row.guardian_name).trim();
  const gFirst = row.guardian_first_name == null ? '' : String(row.guardian_first_name).trim();
  const gLast = row.guardian_last_name == null ? '' : String(row.guardian_last_name).trim();
  const guardianFull = guardian || [gFirst, gLast].filter(Boolean).join(' ').trim();
  const person = child || [first, last].filter(Boolean).join(' ').trim() || guardianFull;
  if (!person) return null;
  const family = guardianFull || last || person;
  return {
    id: String(row.id),
    name: person,
    familyName: family,
    guardianName: guardianFull,
    locationId: String(row.location_id),
    source: sourceLabel(row.source == null ? null : String(row.source)),
    stage: stageLabel(row.stage == null ? null : String(row.stage)),
  };
}

export async function searchLeadsForDesk(
  pool: Sql,
  actor: Actor,
  opts: { q?: unknown; limit?: unknown },
): Promise<{ status: number; body: { leads: LeadSearchHit[] } }> {
  assertStaff(actor);
  const q = String(opts.q ?? '').trim();
  if (q.length < 2) throw new CrmError(400, 'bad_query', 'Type at least two characters.');
  if (q.length > 80) throw new CrmError(400, 'bad_query', 'Search text is too long.');
  const locations = leadSearchLocations(actor);
  if (!locations.length) return { status: 200, body: { leads: [] } };

  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const locParam = push(locations);
  const pattern = push('%' + escapeLike(q) + '%');
  const leadStatus = push(OPEN_LEAD_STATUS);
  const pipeStage = push(OPEN_PIPELINE_STAGE);
  const limit = push(clampLimit(opts.limit));
  const text =
    `select id, location_id, guardian_name, guardian_first_name, guardian_last_name,
            first_name, last_name, child_name, source, stage
       from (
         select l.id::text as id,
                l.location_id,
                l.guardian_name,
                l.guardian_first_name,
                l.guardian_last_name,
                l.first_name,
                l.last_name,
                l.child_name,
                l.source,
                l.pipeline_status as stage
           from leads l
          where l.location_id = any(${locParam}::text[])
            and l.pipeline_status = any(${leadStatus}::text[])
            and (
              coalesce(l.guardian_name, '') ilike ${pattern} escape '\\'
              or coalesce(l.first_name, '') ilike ${pattern} escape '\\'
              or coalesce(l.last_name, '') ilike ${pattern} escape '\\'
              or coalesce(l.child_name, '') ilike ${pattern} escape '\\'
              or coalesce(l.guardian_first_name, '') ilike ${pattern} escape '\\'
              or coalesce(l.guardian_last_name, '') ilike ${pattern} escape '\\'
              or (coalesce(l.first_name, '') || ' ' || coalesce(l.last_name, '')) ilike ${pattern} escape '\\'
              or (coalesce(l.guardian_first_name, '') || ' ' || coalesce(l.guardian_last_name, '')) ilike ${pattern} escape '\\'
            )
         union all
         select lp.person_key as id,
                lp.location_id,
                replace(lp.person_key, '_', ' ') as guardian_name,
                null::text as guardian_first_name,
                null::text as guardian_last_name,
                null::text as first_name,
                null::text as last_name,
                replace(lp.person_key, '_', ' ') as child_name,
                lp.source,
                lp.stage
           from lead_pipeline lp
          where lp.location_id = any(${locParam}::text[])
            and lp.stage = any(${pipeStage}::text[])
            and replace(lp.person_key, '_', ' ') ilike ${pattern} escape '\\'
       ) hits
      order by guardian_name, child_name
      limit ${limit}`;

  const rows = (await pool.query(text, params)).rows;
  const leads = rows.map(hitFromRow).filter((hit): hit is LeadSearchHit => hit != null);
  return { status: 200, body: { leads } };
}
