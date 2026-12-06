/**
 * Facebook lead-ads ingestion. Turns a Facebook Lead Ads submission (the Graph
 * `field_data` array, or a flat object) into a CRM lead with source 'facebook', so a
 * Facebook lead flows into the pipeline and fires the `new_lead` automations like any
 * other lead.
 *
 *   POST /v1/leads/facebook   — staff-authenticated ingestion; GATED by FB_LEADS_ENABLED.
 *
 * While the gate is off (the shipped state) it maps + validates the payload and returns
 * { disabled: true, persisted: false } WITHOUT writing a lead. Nothing here charges or
 * calls Facebook. The live, signature-verified public webhook (which fetches the lead
 * from the Graph API with a page token) is a separate, certified go-live wiring — this
 * module is the mapping + gated write it will reuse. Response is charged:false.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';

export type FacebookLeadsEnv = { FB_LEADS_ENABLED?: string };

export function facebookLeadsEnabled(env: FacebookLeadsEnv | undefined): boolean {
  return env?.FB_LEADS_ENABLED === '1';
}

export function isFacebookLeadsPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'leads' && parts[2] === 'facebook' && parts.length === 3;
}

export type NormalizedLead = {
  locationId: string;
  guardianName: string;
  email: string | null;
  phone: string | null;
  childName: string | null;
  childAge: string | null;
  programInterest: string | null;
  formId: string | null;
  pageId: string | null;
};

// Facebook field names we understand → our lead fields. The left side is lower-cased.
const FIELD_ALIASES: Record<string, keyof NormalizedLead> = {
  full_name: 'guardianName', name: 'guardianName', parent_name: 'guardianName', guardian_name: 'guardianName',
  email: 'email', email_address: 'email',
  phone_number: 'phone', phone: 'phone',
  child_name: 'childName', student_name: 'childName', childs_name: 'childName',
  child_age: 'childAge', age: 'childAge', students_age: 'childAge',
  program: 'programInterest', program_of_interest: 'programInterest', interest: 'programInterest',
};

function clean(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}
function noLink(s: string, label: string): string {
  if (/(tel|sms):/i.test(s)) throw new CrmError(400, 'bad_value', `${label} has a disallowed link.`);
  return s;
}

/**
 * Map a Facebook Lead Ads payload to a normalized lead. Accepts the Graph `field_data`
 * array (`[{ name, values: [v] }]`) or a flat `{ field: value }` object, plus a required
 * `locationId` (resolved from the page mapping at the edge) and optional form/page ids.
 * Pure — no DB, no I/O. Throws on an unknown school or a missing name.
 */
export function mapFacebookLead(payload: Record<string, unknown>): NormalizedLead {
  const out: NormalizedLead = {
    locationId: '', guardianName: '', email: null, phone: null,
    childName: null, childAge: null, programInterest: null,
    formId: payload.form_id == null ? null : clean(payload.form_id, 64),
    pageId: payload.page_id == null ? null : clean(payload.page_id, 64),
  };

  const assign = (field: string, value: unknown) => {
    const key = FIELD_ALIASES[field.toLowerCase().trim()];
    if (!key) return;
    const str = noLink(clean(value, key === 'programInterest' ? 80 : 120), field);
    if (!str) return;
    if (key === 'guardianName' || key === 'locationId') out[key] = str;
    else (out as Record<string, string | null>)[key] = str;
  };

  const fd = payload.field_data;
  if (Array.isArray(fd)) {
    for (const item of fd) {
      const row = item as Record<string, unknown>;
      const name = clean(row.name, 64);
      const values = Array.isArray(row.values) ? row.values : [row.values];
      if (name) assign(name, values[0]);
    }
  } else {
    // Flat object form.
    for (const [k, v] of Object.entries(payload)) {
      if (['field_data', 'form_id', 'page_id', 'locationId', 'location', 'school'].includes(k)) continue;
      assign(k, v);
    }
  }

  const loc = clean(payload.locationId ?? payload.location ?? payload.school, 40);
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'A valid school is required for a Facebook lead.');
  out.locationId = loc;
  if (!out.guardianName) throw new CrmError(400, 'no_name', 'A name is required.');
  if (out.email) out.email = out.email.toLowerCase();
  return out;
}

export async function handleFacebookLead(input: {
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: FacebookLeadsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = facebookLeadsEnabled(input.env);

  const lead = mapFacebookLead(input.body);
  if (!canSeeLocation(input.actor, lead.locationId)) throw new CrmError(404, 'not_found', 'Not found.');

  if (!enabled) {
    return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, lead: publicLead(lead), charged: false as const } };
  }

  let leadId = '';
  try {
    const utm = { source: 'facebook', form_id: lead.formId, page_id: lead.pageId };
    leadId = String((await input.pool.query(
      `insert into leads (location_id, guardian_name, phone, email, child_name, child_age, source, status, pipeline_status, utm)
       values ($1,$2,$3,$4,$5,$6,'facebook','new','new',$7::jsonb) returning id`,
      [lead.locationId, lead.guardianName, lead.phone, lead.email, lead.childName, lead.childAge, JSON.stringify(utm)],
    )).rows[0].id);
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 201, body: { leadId, enabled: true as const, persisted: true as const, lead: publicLead(lead), charged: false as const } };
}

function publicLead(l: NormalizedLead) {
  return {
    locationId: l.locationId, guardianName: l.guardianName, email: l.email, phone: l.phone,
    childName: l.childName, childAge: l.childAge, programInterest: l.programInterest, source: 'facebook',
  };
}
