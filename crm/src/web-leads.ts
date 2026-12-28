/**
 * One way in for a family that wrote to us on a website: the Ask form on goninja.net (gn-ask.ts),
 * names from lvlupma.com (web-names.ts), and party guests who want news (party-news.ts).
 *
 * The lead is the family. web_requests is what they typed. The same phone or email at the same
 * location within 30 days is on the open lead, not a second lead. What is on a lead is never written
 * over from a website: anybody can type somebody else's phone, so staff see both.
 *
 * Nothing here sends a message.
 */
import { captureWebsiteAttribution, phone10, saveWebsiteAttribution, wholeLetters } from './ads-leads.ts';
import { CrmError } from './errors.ts';
import { lockFamily, notMigrated } from './first-class.ts';
import { splitName } from './names.ts';
import type { Sql } from './query.ts';

export type RequestSource = 'goninja.net' | 'chat' | 'free-guide' | 'booking-backup' | 'party guest';
export type WebRequest = {
  key: string; locationId: string; source: RequestSource;
  about: string; message: string; name: string; email: string; phone: string;
  childName?: string; childAge?: string; groupSize?: number | null; groupOn?: string | null;
  texts: boolean; consentWords?: string;
  attr: Record<string, string>;
  /** Somebody has to call. It is on Today until a person says it is done. */
  needsCall: boolean;
};

const DAYS = 30;
export const REQUEST_KEY = /^[A-Za-z0-9_-]{16,64}$/;

/** Control characters out, one space between words, and no longer than `most`. */
export const tidyLine = (value: unknown, most: number): string =>
  wholeLetters((typeof value === 'string' || typeof value === 'number' ? String(value) : '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, most));

/** The boxes of a form. JSON that is something else, like null, is a form with nothing in it. */
export const boxes = (body: unknown): Record<string, unknown> => (body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {});

/** The ad tags a page sent, out of its `utm` box only. */
export const readTags = (body: Record<string, unknown>): Record<string, string> =>
  captureWebsiteAttribution({ utm: boxes(body.utm) });

/** One press at a time. True when this press was saved before. */
export async function pressSaved(db: Sql, key: string): Promise<boolean> {
  await db.query(`select pg_advisory_xact_lock(hashtext($1))`, [`web-request:${key}`]);
  return !!(await db.query(`select 1 from web_requests where request_key = $1`, [key])).rowCount;
}

const DAY_WORDS = `to_char(now() at time zone 'America/Chicago', 'FMMon FMDD')`;

/** Inside a transaction, after pressSaved. */
export async function saveWebRequest(db: Sql, ask: WebRequest): Promise<{ id: string; leadId: string; newLead: boolean }> {
  const email = ask.email.trim().toLowerCase(), digits = phone10(ask.phone);
  if (!email && !digits) throw new CrmError(400, 'no_contact', 'A phone or an email is needed.');
  await lockFamily(db, ask.locationId, { email, phone: ask.phone });
  const known = (await db.query(
    `select id, phone, lower(btrim(coalesce(email, ''))) = $2 as same_email from leads
      where location_id = $1 and pipeline_status not in ('lost', 'converted') and converted_member_id is null
        and (($2 <> '' and lower(btrim(coalesce(email, ''))) = $2) or ($3 <> '' and right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $3))
        and (created_at > now() - interval '${DAYS} days' or exists (select 1 from web_requests w where w.lead_id = leads.id and w.created_at > now() - interval '${DAYS} days'))
      order by (lower(btrim(coalesce(email, ''))) = $2 and right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $3) desc, created_at desc, id limit 1`,
    [ask.locationId, email, digits],
  )).rows[0];
  const parent = splitName(ask.name), child = splitName(ask.childName || '');
  const leadId = known ? String(known.id) : String((await db.query(
    `insert into leads (location_id, guardian_name, guardian_first_name, guardian_last_name, email, phone, child_name, first_name, last_name, child_age, source, status, pipeline_status, utm)
     values ($1, $2, nullif($3, ''), nullif($4, ''), nullif($5, ''), nullif($6, ''), nullif($7, ''), nullif($8, ''), nullif($9, ''), nullif($10, ''), $11, 'new', 'new', $12::jsonb) returning id`,
    [ask.locationId, ask.name, parent.firstName, parent.lastName, email, ask.phone, ask.childName || '', child.firstName, child.lastName, ask.childAge || '', ask.source, JSON.stringify(ask.attr)],
  )).rows[0].id);
  const day = (await db.query(`select ${DAY_WORDS} as day`)).rows[0].day;
  // One short line for a day. What they wrote is in the request, on the card of the lead. A note holds
  // 1000 letters, and the staff write in it too: where the line does not fit, the note stays as it is.
  await db.query(
    `update leads set note = $2 || case when coalesce(note, '') = '' then '' else E'\\n' || note end
      where id = $1 and position($2 in coalesce(note, '')) = 0 and char_length(coalesce(note, '')) + char_length($2) < 1000`, [leadId, `${day}: ${SOURCE_WORDS[ask.source]}`]);
  // The yes is for the phone typed with it, so it counts only when that is the phone on the lead.
  const words = ask.texts && digits ? tidyLine(ask.consentWords, 1000) : '';
  if (words && (!known || phone10(String(known.phone || '')) === digits)) {
    await db.query(`update leads set text_consent_at = now(), text_consent_words = $2 where id = $1 and text_consent_at is null`, [leadId, words]);
  }
  // The ad that brought a known lead stays. The tags of this request are in the request.
  if (!known || !(await db.query(`select 1 from lead_ad_attribution where lead_id = $1`, [leadId])).rowCount) await saveWebsiteAttribution(db, { leadId, locationId: ask.locationId, attr: ask.attr });
  const id = String((await db.query(
    `insert into web_requests (request_key, location_id, source, lead_id, about, message, name, email, phone, child_name, child_age, group_size, group_on, texts, consent_words, attr, needs_call)
     values ($1, $2, $3, $4, nullif($5, ''), nullif($6, ''), $7, nullif($8, ''), nullif($9, ''), nullif($10, ''), nullif($11, ''), $12, $13, $14, nullif($15, ''), $16::jsonb, $17) returning id`,
    [ask.key, ask.locationId, ask.source, leadId, ask.about, ask.message, ask.name, email, ask.phone, ask.childName || '', ask.childAge || '', ask.groupSize ?? null, ask.groupOn ?? null,
      !!words, words, JSON.stringify(ask.attr), ask.needsCall],
  )).rows[0].id);
  return { id, leadId, newLead: !known };
}

/** What staff read for each door. */
export const SOURCE_WORDS: Record<RequestSource, string> = {
  'goninja.net': 'Asked on goninja.net', chat: 'Website chat', 'free-guide': 'Asked for the parent guide', 'booking-backup': 'Asked for a free class while booking was down', 'party guest': 'Wants Go Ninja news',
};

export type RequestView = {
  id: string; leadId: string; locationId: string; source: string; what: string; about: string; message: string; name: string; phone: string; email: string;
  childAge: string; groupSize: number | null; groupOn: string | null; texts: boolean; needsCall: boolean; called: boolean; at: string;
};
export const REQUEST_COLUMNS = `w.id, w.lead_id, w.location_id, w.source, w.about, w.message, w.name, w.phone, w.email, w.child_name, w.child_age, w.group_size, w.group_on::text as group_on, w.texts, w.needs_call, w.handled_at, w.created_at`;
export const requestView = (row: Record<string, any>): RequestView => ({
  id: String(row.id), leadId: String(row.lead_id), locationId: String(row.location_id), source: String(row.source), what: SOURCE_WORDS[row.source as RequestSource] || String(row.source),
  about: String(row.about || ''), message: String(row.message || ''), name: String(row.name), phone: String(row.phone || ''), email: String(row.email || ''),
  childAge: String(row.child_age || ''), groupSize: row.group_size ?? null, groupOn: row.group_on ?? null, texts: row.texts === true, needsCall: row.needs_call === true, called: !!row.handled_at,
  at: new Date(row.created_at).toISOString(),
});

/** The last three requests of each lead, newest first. Nothing on a database without migration 262. */
export async function requestsOfLeads(db: Pick<Sql, 'query'>, leadIds: string[]): Promise<Map<string, RequestView[]>> {
  const out = new Map<string, RequestView[]>();
  if (!leadIds.length) return out;
  try {
    const rows = (await db.query(
      `select * from (select ${REQUEST_COLUMNS}, row_number() over (partition by w.lead_id order by w.created_at desc, w.id) as n from web_requests w where w.lead_id = any($1::uuid[])) w where w.n <= 3 order by w.created_at desc`, [leadIds])).rows;
    for (const row of rows) out.set(String(row.lead_id), [...out.get(String(row.lead_id)) || [], requestView(row)]);
  } catch (err) {
    if (!notMigrated(err)) throw err;
  }
  return out;
}
