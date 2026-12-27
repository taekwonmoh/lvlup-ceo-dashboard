/**
 * Kiki's party concierge API. The CRM does not create TinyURL links and does
 * not send the host email. Kiki claims a newly paid party, saves a verified
 * short link to the guest RSVP page, then records that the host was emailed.
 *
 * GET  /v1/bot/parties/ready
 * POST /v1/bot/parties/:id/claim
 * GET  /v1/bot/parties/:id
 * POST /v1/bot/parties/:id/short-link
 * POST /v1/bot/parties/:id/rename
 * GET  /v1/bot/parties/:id/confirmation
 * POST /v1/bot/parties/:id/emailed
 * POST /v1/bot/parties/:id/fail
 */
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { guestLink, hostLink, MAX_CHILDREN, partyPlace } from './party-words.ts';
import { choosePartyAlias, partyAliasBase } from './tinyurl.ts';
import {
  CANCEL_POLICY_LINE, DROPOFF_LINE, HEADCOUNT_FAQ, INCLUDED_LINE, INVITATION_LINK,
  PERKS_LINE, SEATING_LINE, SOCKS_LINE, TIP_LINE, defaultTemplate, parkingLine, renderTemplate,
} from './party-flow.ts';
import { assertUuid, type Sql } from './query.ts';
import { auditBot, botCan, type BotActor } from './bot-auth.ts';

const CLAIM_MS = 15 * 60 * 1000;

export function isPartyConciergePath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'bot' && parts[2] === 'parties';
}

export function partyTitle(row: { child_first?: unknown; child_last?: unknown; child_name?: unknown; host_name?: unknown; host_last?: unknown; party_title?: unknown }): string {
  const saved = String(row.party_title || '').trim();
  if (saved) return saved;
  const first = String(row.child_first || '').trim();
  const last = String(row.child_last || '').trim();
  if (first && last) return `${first} ${last}'s Birthday Party`;
  const child = String(row.child_name || '').trim();
  if (child && child.includes(' ')) return `${child}'s Birthday Party`;
  const hostLast = String(row.host_last || '').trim() || String(row.host_name || '').trim().split(/\s+/).slice(-1)[0] || 'Family';
  return `${hostLast} Family Birthday Party`;
}

function hostLastOf(row: Record<string, unknown>): string {
  const stored = String(row.host_last || '').trim();
  if (stored) return stored;
  const parts = String(row.host_name || '').trim().split(/\s+/);
  return parts.length ? parts[parts.length - 1] : '';
}

async function requireSwitch(db: Sql) {
  if (!(await featureOn(db, 'party_concierge'))) {
    throw new CrmError(409, 'party_concierge_off', 'Party concierge is off.');
  }
  const settings = (await db.query(`select since from crm_party_concierge_settings where id = true`)).rows[0];
  if (!settings?.since) {
    await db.query(`update crm_party_concierge_settings set since = now() where id = true and since is null`);
  }
}

async function sinceOf(db: Sql): Promise<string> {
  const row = (await db.query(`select since from crm_party_concierge_settings where id = true`)).rows[0];
  if (!row?.since) throw new CrmError(409, 'party_concierge_off', 'Party concierge is off.');
  return new Date(row.since).toISOString();
}

const PAID = `
  b.payment_status = 'paid'
  and b.status = 'booked'
  and coalesce(b.source, '') <> 'gymdesk_import'
  and b.created_at >= $1::timestamptz
`;

async function loadPaid(db: Sql, id: string, bot: BotActor) {
  const row = (await db.query(
    `select b.*, (s.starts_at at time zone 'America/Chicago')::date::text as party_date,
            to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as party_time,
            p.guest_capacity as package_capacity
       from party_bookings b
       join party_slots s on s.id = b.slot_id
       left join party_packages p on p.id = b.package_id
      where b.id = $1`,
    [id],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  botCan(bot, 'party.concierge', String(row.location_id));
  return row;
}

function qualify(row: Record<string, unknown>, since: string): boolean {
  return String(row.payment_status) === 'paid'
    && String(row.status) === 'booked'
    && String(row.source || '') !== 'gymdesk_import'
    && new Date(row.created_at as string).getTime() >= Date.parse(since);
}

function view(row: Record<string, unknown>, job: Record<string, unknown> | null) {
  const brand = String(row.brand || (String(row.location_id).startsWith('goninja') ? 'goninja' : 'lvlup'));
  const guest = guestLink(String(row.guest_code));
  return {
    id: String(row.id),
    brand,
    locationId: String(row.location_id),
    title: partyTitle(row),
    childFirst: String(row.child_first || ''),
    childLast: String(row.child_last || ''),
    hostName: String(row.host_name || ''),
    hostLast: hostLastOf(row),
    hostEmail: String(row.host_email || ''),
    date: String(row.party_date || ''),
    time: String(row.party_time || ''),
    guestCapacity: Number(row.guest_capacity || row.package_capacity || MAX_CHILDREN),
    guestLink: guest,
    shortUrl: job?.short_url ? String(job.short_url) : (row.short_url ? String(row.short_url) : null),
    shortAlias: job?.short_alias ? String(job.short_alias) : (row.short_alias ? String(row.short_alias) : null),
    suggestedAlias: brand === 'goninja' ? safeAlias(row) : null,
    linkStyle: brand === 'goninja' ? 'goninja.live' : 'tinyurl.com',
    autoEmail: brand === 'goninja',
    needsReview: brand !== 'goninja',
    fromAccount: brand === 'goninja' ? 'goninja' : 'lvlup',
    status: job ? String(job.status) : 'queued',
    emailState: job ? String(job.email_state) : 'unsent',
    claimedUntil: job?.claimed_until ? new Date(String(job.claimed_until)).toISOString() : null,
  };
}

function safeAlias(row: Record<string, unknown>): string | null {
  try { return partyAliasBase(hostLastOf(row), String(row.party_date || '')); }
  catch { return null; }
}

async function jobOf(db: Sql, id: string) {
  return (await db.query(`select * from crm_party_concierge where booking_id = $1`, [id])).rows[0] || null;
}

async function ensureJob(db: Sql, id: string) {
  await db.query(
    `insert into crm_party_concierge (booking_id) values ($1) on conflict (booking_id) do nothing`,
    [id],
  );
  return jobOf(db, id);
}

function assertGuestDestination(url: string, guestCode: string, hostCode: string) {
  if (!url.startsWith('https://')) throw new CrmError(400, 'bad_link', 'Save an https short link.');
  if (url.includes(hostCode) || /party-host/i.test(url)) {
    throw new CrmError(400, 'host_link', 'The short link cannot use the private host page.');
  }
  if (!url.includes('tinyurl.com') && !url.includes('goninja.live')) {
    throw new CrmError(400, 'bad_link', 'Save the TinyURL link Kiki created.');
  }
  void guestCode;
}

export async function handlePartyConcierge(input: {
  method: string;
  parts: string[];
  bot: BotActor;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  await requireSwitch(input.pool);
  botCan(input.bot, 'party.concierge');
  const since = await sinceOf(input.pool);
  const { method, parts, bot, body, pool } = input;

  if (method === 'GET' && parts.length === 4 && parts[3] === 'ready') {
    const rows = (await pool.query(
      `select b.*, (s.starts_at at time zone 'America/Chicago')::date::text as party_date,
              to_char(s.starts_at at time zone 'America/Chicago', 'HH24:MI') as party_time,
              p.guest_capacity as package_capacity, j.status as job_status, j.email_state, j.claimed_until, j.short_url, j.short_alias
         from party_bookings b
         join party_slots s on s.id = b.slot_id
         left join party_packages p on p.id = b.package_id
         left join crm_party_concierge j on j.booking_id = b.id
        where ${PAID}
          and b.location_id = any($2::text[])
          and (j.booking_id is null or j.email_state <> 'sent')
          and (j.status is null or j.status in ('queued', 'failed', 'claimed', 'linked'))
        order by b.created_at, b.id
        limit 50`,
      [since, bot.locationIds],
    )).rows;
    await auditBot(pool, bot, 'bot_party_ready', null, 'party', null);
    return { status: 200, body: { parties: rows.map(row => view(row, row.job_status ? row : null)), since } };
  }

  const id = assertUuid(parts[3] || '');
  const party = await loadPaid(pool, id, bot);
  const sinceMs = Date.parse(since);
  if (!qualify(party, since) && method !== 'GET') {
    throw new CrmError(409, 'not_ready', 'Only a newly paid host booking can be processed.');
  }
  if (method === 'GET' && parts.length === 4) {
    if (!qualify(party, since) && new Date(String(party.created_at)).getTime() < sinceMs) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const job = await jobOf(pool, id);
    return { status: 200, body: { party: view(party, job), hostLink: hostLink(String(party.host_code)) } };
  }

  if (method === 'POST' && parts[4] === 'claim') {
    if (!qualify(party, since)) throw new CrmError(409, 'not_ready', 'Only a newly paid host booking can be processed.');
    await ensureJob(pool, id);
    const claimed = await pool.query(
      `update crm_party_concierge
          set status = 'claimed', claimed_by = $2, claimed_until = now() + ($3 || ' milliseconds')::interval, updated_at = now()
        where booking_id = $1
          and email_state <> 'sent'
          and (claimed_until is null or claimed_until < now() or claimed_by = $2)
        returning *`,
      [id, bot.email, String(CLAIM_MS)],
    );
    if (!claimed.rowCount) throw new CrmError(409, 'claimed', 'Another run already claimed this party.');
    await auditBot(pool, bot, 'bot_party_claim', String(party.location_id), 'party', id);
    return { status: 200, body: { party: view(party, claimed.rows[0]) } };
  }

  const job = await ensureJob(pool, id);
  if (job.claimed_by && job.claimed_by !== bot.email && job.claimed_until && new Date(job.claimed_until).getTime() > Date.now()) {
    throw new CrmError(409, 'claimed', 'Another run already claimed this party.');
  }

  if (method === 'POST' && parts[4] === 'short-link') {
    const shortUrl = String(body.shortUrl || '').trim();
    const destination = String(body.destination || guestLink(String(party.guest_code))).trim();
    if (destination !== guestLink(String(party.guest_code))) {
      throw new CrmError(400, 'bad_link', 'The short link must open the guest RSVP page.');
    }
    assertGuestDestination(shortUrl, String(party.guest_code), String(party.host_code));
    if (job.short_url && job.short_url !== shortUrl) {
      throw new CrmError(409, 'link_kept', 'This party already has a short link.');
    }
    const alias = String(body.alias || '').trim() || null;
    await pool.query(
      `update crm_party_concierge set short_url = $2, short_alias = $3, status = 'linked', updated_at = now() where booking_id = $1`,
      [id, shortUrl, alias],
    );
    await pool.query(
      `update party_bookings set short_url = $2, short_alias = coalesce($3, short_alias), short_status = 'verified', short_target = $4, public_url = $4 where id = $1`,
      [id, shortUrl, alias, destination],
    );
    await auditBot(pool, bot, 'bot_party_short_link', String(party.location_id), 'party', id);
    return { status: 200, body: { party: view(party, await jobOf(pool, id)) } };
  }

  if (method === 'POST' && parts[4] === 'rename') {
    const title = String(body.title || '').trim();
    if (!title || title.length > 80) throw new CrmError(400, 'bad_name', 'Write a party title under 80 characters.');
    await pool.query(`update party_bookings set party_title = $2, updated_at = now() where id = $1`, [id, title]);
    await auditBot(pool, bot, 'bot_party_rename', String(party.location_id), 'party', id, { title });
    const fresh = await loadPaid(pool, id, bot);
    return { status: 200, body: { party: view(fresh, await jobOf(pool, id)) } };
  }

  if (method === 'GET' && parts[4] === 'confirmation') {
    const current = await jobOf(pool, id);
    const short = String(current?.short_url || '');
    if (!short) throw new CrmError(409, 'need_link', 'Save the short link before the confirmation.');
    const brand = String(party.brand || 'goninja');
    const place = String(party.location_id).startsWith('goninja') ? partyPlace(String(party.location_id)) : { address: '', placeName: 'LVLUP', school: 'LVLUP' };
    const fields = {
      partyName: partyTitle(party),
      when: `${party.party_date} ${party.party_time}`,
      shortLink: short,
      school: place.placeName,
      tipLine: TIP_LINE,
      headcountFaq: HEADCOUNT_FAQ,
      seating: SEATING_LINE,
      parking: String(party.location_id).startsWith('goninja') ? parkingLine(String(party.location_id)) : '',
      tipLink: '',
      hostLink: hostLink(String(party.host_code)),
      address: place.address,
      socks: SOCKS_LINE,
      dropoff: DROPOFF_LINE,
      guestDropoff: '',
      included: INCLUDED_LINE,
      perks: PERKS_LINE,
      invitationLink: INVITATION_LINK,
      cancelPolicy: CANCEL_POLICY_LINE,
    };
    const template = defaultTemplate('confirmation', String(party.location_id).startsWith('goninja') ? String(party.location_id) : 'goninjaW');
    const text = brand === 'goninja' ? renderTemplate(template.body, fields) : `${partyTitle(party)}\n\nShare the RSVP page:\n${short}\n`;
    if (!text.includes('\n' + short + '\n') && !text.endsWith('\n' + short) && !text.includes('Share the RSVP page:\n' + short)) {
      throw new CrmError(500, 'bad_template', 'The short link must sit on its own line.');
    }
    return {
      status: 200,
      body: {
        to: String(party.host_email),
        subject: brand === 'goninja' ? renderTemplate(template.subject, fields) : 'Your party',
        text,
        shortLink: short,
        autoEmail: brand === 'goninja',
        needsReview: brand !== 'goninja',
        fromAccount: brand === 'goninja' ? 'goninja' : 'lvlup',
        sent: current?.email_state === 'sent',
      },
    };
  }

  if (method === 'POST' && parts[4] === 'emailed') {
    const current = await jobOf(pool, id);
    if (current?.email_state === 'sent') {
      return { status: 200, body: { recorded: true, duplicate: true, sent: true } };
    }
    if (String(party.brand || 'goninja') !== 'goninja' && body.reviewedByMike !== true) {
      await pool.query(`update crm_party_concierge set email_state = 'needs_review', updated_at = now() where booking_id = $1`, [id]);
      throw new CrmError(409, 'needs_review', 'LVLUP party emails wait for Mike to review them.');
    }
    if (!current?.short_url) throw new CrmError(409, 'need_link', 'Save the short link before recording the email.');
    await pool.query(
      `update crm_party_concierge
          set email_state = 'sent', status = 'done', emailed_at = now(), email_error = null, updated_at = now()
        where booking_id = $1 and email_state <> 'sent'`,
      [id],
    );
    await auditBot(pool, bot, 'bot_party_emailed', String(party.location_id), 'party', id);
    return { status: 200, body: { recorded: true, duplicate: false, sent: true } };
  }

  if (method === 'POST' && parts[4] === 'fail') {
    const current = await jobOf(pool, id);
    if (current?.email_state === 'sent') throw new CrmError(409, 'already_sent', 'This host was already emailed.');
    const reason = String(body.reason || 'failed').slice(0, 200);
    await pool.query(
      `update crm_party_concierge
          set status = 'failed', email_state = case when email_state = 'sent' then email_state else 'failed' end,
              email_error = $2, claimed_until = now(), updated_at = now()
        where booking_id = $1`,
      [id, reason],
    );
    await auditBot(pool, bot, 'bot_party_fail', String(party.location_id), 'party', id, { reason });
    return { status: 200, body: { recorded: true, retry: true } };
  }

  void choosePartyAlias;
  throw new CrmError(404, 'not_found', 'Not found.');
}
