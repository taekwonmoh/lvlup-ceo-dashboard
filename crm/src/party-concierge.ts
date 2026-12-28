/**
 * Kiki's party concierge API. The CRM does not create TinyURL links and does
 * not send the host email. Kiki claims a newly paid party, uses its own short
 * guest link (goninja.net/p/smith0205) or saves a verified one, then records
 * that the host was emailed.
 *
 * GET  /v1/bot/parties/ready
 * POST /v1/bot/parties/:id/claim
 * GET  /v1/bot/parties/:id
 * POST /v1/bot/parties/:id/short-link
 * POST /v1/bot/parties/:id/rename
 * GET  /v1/bot/parties/:id/confirmation
 * POST /v1/bot/parties/:id/sending
 * POST /v1/bot/parties/:id/emailed
 * POST /v1/bot/parties/:id/fail
 */
import { randomBytes } from 'node:crypto';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { guestLink, longGuestLink, MAX_CHILDREN } from './party-words.ts';
import { partyAliasBase } from './tinyurl.ts';
import { assertUuid, type Sql } from './query.ts';
import { assertOwner, auditBot, botCan, type BotActor } from './bot-auth.ts';
import type { Actor } from './auth.ts';

const CLAIM_MS = 15 * 60 * 1000;

export function isPartyConciergePath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'bot' && parts[2] === 'parties';
}

export function partyBrand(locationId: string): 'goninja' | 'lvlup' {
  return locationId === 'goninjaW' || locationId === 'goninjaV' ? 'goninja' : 'lvlup';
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

export function isOwnerPartyReviewPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'owner' || parts[2] !== 'party-concierge') return false;
  if (parts.length === 3) return method === 'GET';
  return method === 'POST' && parts.length === 5 && ['approve', 'mark-sent', 'allow-retry'].includes(parts[4]);
}

function confirmationContent(party: Record<string, unknown>, short: string): string {
  return `${partyTitle(party)}\n${short}`;
}

function approvalMatches(job: Record<string, unknown> | null, party: Record<string, unknown>): boolean {
  if (!job?.approved_at || !job.short_url) return false;
  return String(job.approved_to || '') === String(party.host_email || '')
    && String(job.approved_link || '') === String(job.short_url || '')
    && String(job.approved_content || '') === confirmationContent(party, String(job.short_url));
}

async function clearApproval(db: Sql, id: string) {
  await db.query(
    `update crm_party_concierge
        set approved_by = null, approved_at = null, approved_to = null, approved_link = null, approved_content = null, updated_at = now()
      where booking_id = $1`,
    [id],
  );
}

function templateName(locationId: string): string | null {
  if (locationId === 'goninjaW') return 'Waunakee GoNinja Party Confirmation';
  if (locationId === 'goninjaV') return 'Verona GoNinja Party Confirmation';
  return null;
}

async function requireSwitch(db: Sql) {
  if (!(await featureOn(db, 'party_concierge'))) {
    throw new CrmError(409, 'party_concierge_off', 'Party concierge is off.');
  }
}

async function sinceOf(db: Sql): Promise<string> {
  const row = (await db.query(`select since from crm_party_concierge_settings where id = true`)).rows[0];
  if (!row?.since) throw new CrmError(409, 'party_concierge_off', 'Party concierge has no start time yet.');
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
  const brand = partyBrand(String(row.location_id));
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
    guestLink: guestLink(row),
    shortUrl: shortUrlOf(row, job),
    shortAlias: String(job?.short_alias || row.short_alias || row.guest_short || '') || null,
    suggestedAlias: brand === 'goninja' ? safeAlias(row) : null,
    linkStyle: brand !== 'goninja' ? 'tinyurl.com' : row.guest_short ? 'goninja.net' : 'goninja.live',
    autoEmail: brand === 'goninja',
    needsReview: brand !== 'goninja',
    fromAccount: brand === 'goninja' ? 'goninja' : 'lvlup',
    templateName: templateName(String(row.location_id)),
    status: job ? String(job.status) : 'queued',
    emailState: job ? String(job.email_state) : 'unsent',
    claimedUntil: job?.claimed_until ? new Date(String(job.claimed_until)).toISOString() : null,
  };
}

/** The link Kiki saved, or the short guest link the party got when it was booked. */
function shortUrlOf(party: Record<string, unknown>, job: Record<string, unknown> | null): string | null {
  const saved = job?.short_url || party.short_url;
  if (saved) return String(saved);
  return party.guest_short ? guestLink(party) : null;
}

function safeAlias(row: Record<string, unknown>): string | null {
  if (row.guest_short) return String(row.guest_short);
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

/** A send that started and was not confirmed must not be offered again. */
async function holdUnconfirmedSends(db: Sql) {
  await db.query(
    `update crm_party_concierge
        set email_state = 'needs_review', status = 'failed',
            email_error = coalesce(email_error, 'Send started and was not confirmed.'),
            updated_at = now()
      where email_state = 'sending'
        and (claimed_until is null or claimed_until < now())`,
  );
}

function claimTokenOf(body: Record<string, unknown>, search?: URLSearchParams): string {
  return String(body.claimToken || search?.get('claimToken') || '').trim();
}

function assertClaim(job: Record<string, unknown> | null, token: string) {
  if (!token || !job?.claim_token || String(job.claim_token) !== token) {
    throw new CrmError(409, 'claim_token', 'Use the claim token from this run.');
  }
  if (!job.claimed_until || new Date(String(job.claimed_until)).getTime() <= Date.now()) {
    throw new CrmError(409, 'claim_expired', 'This claim has ended.');
  }
}

function assertGuestDestination(url: string, party: Record<string, unknown>) {
  if (!url.startsWith('https://')) throw new CrmError(400, 'bad_link', 'Save an https short link.');
  if ([party.host_code, party.host_short].some(code => code && url.includes(String(code))) || /party-host|goninja\.net\/h(\/|$)/i.test(url)) {
    throw new CrmError(400, 'host_link', 'The short link cannot use the private host page.');
  }
  if (party.guest_short && url === guestLink(party)) return;
  if (!url.includes('tinyurl.com') && !url.includes('goninja.live')) {
    throw new CrmError(400, 'bad_link', 'Save the TinyURL link Kiki created.');
  }
}

export async function handlePartyConcierge(input: {
  method: string;
  parts: string[];
  bot: BotActor;
  body: Record<string, unknown>;
  pool: Sql;
  search?: URLSearchParams;
}): Promise<{ status: number; body: unknown }> {
  await requireSwitch(input.pool);
  botCan(input.bot, 'party.concierge');
  const since = await sinceOf(input.pool);
  const { method, parts, bot, body, pool } = input;
  await holdUnconfirmedSends(pool);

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
          and (j.booking_id is null or j.email_state not in ('sent', 'sending', 'needs_review'))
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
  if (!qualify(party, since)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  if (method === 'GET' && parts.length === 4) {
    const job = await jobOf(pool, id);
    await auditBot(pool, bot, 'bot_party_read', String(party.location_id), 'party', id);
    return { status: 200, body: { party: view(party, job) } };
  }

  if (method === 'POST' && parts[4] === 'claim') {
    await ensureJob(pool, id);
    const current = await jobOf(pool, id);
    if (current?.email_state === 'sending' || current?.email_state === 'needs_review' || current?.email_state === 'sent') {
      throw new CrmError(409, 'needs_review', 'This party needs a person to check the host email before another send.');
    }
    const token = randomBytes(24).toString('hex');
    const claimed = await pool.query(
      `update crm_party_concierge
          set status = 'claimed', claimed_by = $2, claim_token = $4,
              claimed_until = now() + ($3 || ' milliseconds')::interval, updated_at = now()
        where booking_id = $1
          and email_state not in ('sent', 'sending', 'needs_review')
          and (claimed_until is null or claimed_until < now())
        returning *`,
      [id, bot.email, String(CLAIM_MS), token],
    );
    if (!claimed.rowCount) throw new CrmError(409, 'claimed', 'Another run already claimed this party.');
    await auditBot(pool, bot, 'bot_party_claim', String(party.location_id), 'party', id);
    return { status: 200, body: { party: view(party, claimed.rows[0]), claimToken: token } };
  }

  const job = await ensureJob(pool, id);
  const token = claimTokenOf(body, input.search);

  if (method === 'POST' && parts[4] === 'short-link') {
    assertClaim(job, token);
    const shortUrl = String(body.shortUrl || '').trim();
    const destination = String(body.destination || guestLink(party)).trim();
    if (destination !== guestLink(party) && destination !== longGuestLink(party)) {
      throw new CrmError(400, 'bad_link', 'The short link must open the guest RSVP page.');
    }
    assertGuestDestination(shortUrl, party);
    if (job.short_url && job.short_url !== shortUrl) {
      throw new CrmError(409, 'link_kept', 'This party already has a short link.');
    }
    const alias = String(body.alias || '').trim() || null;
    await pool.query(
      `update crm_party_concierge set short_url = $2, short_alias = $3, status = 'linked', updated_at = now()
        where booking_id = $1 and claim_token = $4`,
      [id, shortUrl, alias, token],
    );
    await pool.query(
      `update party_bookings set short_url = $2, short_alias = coalesce($3, short_alias), short_status = 'verified', short_target = $4, public_url = $4 where id = $1`,
      [id, shortUrl, alias, destination],
    );
    await auditBot(pool, bot, 'bot_party_short_link', String(party.location_id), 'party', id);
    return { status: 200, body: { party: view(party, await jobOf(pool, id)) } };
  }

  if (method === 'POST' && parts[4] === 'rename') {
    assertClaim(job, token);
    const title = String(body.title || '').trim();
    if (!title || title.length > 80) throw new CrmError(400, 'bad_name', 'Write a party title under 80 characters.');
    await pool.query(`update party_bookings set party_title = $2, updated_at = now() where id = $1`, [id, title]);
    await clearApproval(pool, id);
    await auditBot(pool, bot, 'bot_party_rename', String(party.location_id), 'party', id, { title });
    const fresh = await loadPaid(pool, id, bot);
    return { status: 200, body: { party: view(fresh, await jobOf(pool, id)) } };
  }

  if (method === 'GET' && parts[4] === 'confirmation') {
    assertClaim(job, token);
    const current = await jobOf(pool, id);
    const short = shortUrlOf(party, current);
    if (!short) throw new CrmError(409, 'need_link', 'Save the short link before the confirmation.');
    const brand = partyBrand(String(party.location_id));
    return {
      status: 200,
      body: {
        to: String(party.host_email),
        templateName: templateName(String(party.location_id)),
        shortLink: short,
        text: short,
        autoEmail: brand === 'goninja',
        needsReview: brand !== 'goninja',
        fromAccount: brand === 'goninja' ? 'goninja' : 'lvlup',
        sent: current?.email_state === 'sent',
        emailState: current?.email_state || 'unsent',
        approved: brand === 'goninja' || approvalMatches(current, party),
        content: confirmationContent(party, short),
      },
    };
  }

  if (method === 'POST' && parts[4] === 'sending') {
    assertClaim(job, token);
    if (partyBrand(String(party.location_id)) !== 'goninja' && !approvalMatches(job, party)) {
      throw new CrmError(409, 'awaiting_approval', 'This LVLUP party email is waiting for the owner to approve it.');
    }
    const short = shortUrlOf(party, job);
    if (!short) throw new CrmError(409, 'need_link', 'Save the short link before sending.');
    if (job.email_state === 'sent') return { status: 200, body: { reserved: false, sent: true } };
    if (job.email_state === 'sending' && String(job.claim_token) === token) {
      return { status: 200, body: { reserved: true, duplicate: true } };
    }
    const reserved = await pool.query(
      `update crm_party_concierge
          set email_state = 'sending', short_url = coalesce(short_url, $3), updated_at = now()
        where booking_id = $1 and claim_token = $2 and email_state in ('unsent', 'failed')
        returning *`,
      [id, token, short],
    );
    if (!reserved.rowCount) throw new CrmError(409, 'needs_review', 'This host email is already in progress or needs review.');
    await auditBot(pool, bot, 'bot_party_sending', String(party.location_id), 'party', id);
    return { status: 200, body: { reserved: true, duplicate: false } };
  }

  if (method === 'POST' && parts[4] === 'emailed') {
    const current = await jobOf(pool, id);
    if (current?.email_state === 'sent') {
      return { status: 200, body: { recorded: true, duplicate: true, sent: true } };
    }
    assertClaim(current, token);
    if (current?.email_state !== 'sending') {
      throw new CrmError(409, 'not_sending', 'Reserve the send before recording that the host was emailed.');
    }
    await pool.query(
      `update crm_party_concierge
          set email_state = 'sent', status = 'done', emailed_at = now(), email_error = null, updated_at = now()
        where booking_id = $1 and claim_token = $2 and email_state = 'sending'`,
      [id, token],
    );
    await auditBot(pool, bot, 'bot_party_emailed', String(party.location_id), 'party', id);
    return { status: 200, body: { recorded: true, duplicate: false, sent: true } };
  }

  if (method === 'POST' && parts[4] === 'fail') {
    const current = await jobOf(pool, id);
    if (current?.email_state === 'sent') throw new CrmError(409, 'already_sent', 'This host was already emailed.');
    assertClaim(current, token);
    const reason = String(body.reason || 'failed').slice(0, 200);
    if (current?.email_state === 'sending' || current?.email_state === 'needs_review') {
      await pool.query(
        `update crm_party_concierge
            set status = 'failed', email_state = 'needs_review', email_error = $2, updated_at = now()
          where booking_id = $1 and claim_token = $3`,
        [id, reason, token],
      );
      await auditBot(pool, bot, 'bot_party_fail', String(party.location_id), 'party', id, { reason, retry: false });
      return { status: 200, body: { recorded: true, retry: false, needsReview: true } };
    }
    await pool.query(
      `update crm_party_concierge
          set status = 'failed', email_state = 'failed', email_error = $2, claimed_until = now(), claim_token = null, updated_at = now()
        where booking_id = $1 and claim_token = $3 and email_state in ('unsent', 'failed')`,
      [id, reason, token],
    );
    await auditBot(pool, bot, 'bot_party_fail', String(party.location_id), 'party', id, { reason, retry: true });
    return { status: 200, body: { recorded: true, retry: true } };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

async function reviewRow(db: Sql, id: string) {
  return (await db.query(
    `select b.id, b.location_id, b.host_email, b.party_title, b.child_first, b.child_last, b.child_name, b.host_name,
            j.email_state, j.email_error, j.short_url, j.approved_by, j.approved_at, j.approved_to, j.approved_link, j.approved_content
       from party_bookings b
       join crm_party_concierge j on j.booking_id = b.id
      where b.id = $1`,
    [id],
  )).rows[0] || null;
}

export async function handleOwnerPartyReview(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  const owner = assertOwner(input.actor);
  await requireSwitch(input.pool);
  if (input.method === 'GET') {
    const rows = (await input.pool.query(
      `select b.id, b.location_id, b.host_email, b.party_title, b.child_first, b.child_last, b.child_name, b.host_name,
              j.email_state, j.email_error, j.short_url, j.approved_at, j.approved_to, j.approved_link, j.approved_content
         from crm_party_concierge j
         join party_bookings b on b.id = j.booking_id
        where j.email_state = 'needs_review'
           or (b.location_id not in ('goninjaW', 'goninjaV') and j.short_url is not null and j.email_state not in ('sent', 'sending'))
        order by j.updated_at, b.id
        limit 50`,
    )).rows;
    return {
      status: 200,
      body: {
        parties: rows.map(row => ({
          id: String(row.id),
          locationId: String(row.location_id),
          title: partyTitle(row),
          to: String(row.host_email || ''),
          shortLink: row.short_url ? String(row.short_url) : null,
          content: row.short_url ? confirmationContent(row, String(row.short_url)) : null,
          emailState: String(row.email_state),
          emailError: row.email_error ? String(row.email_error) : null,
          approved: approvalMatches(row, row),
          waitingForApproval: partyBrand(String(row.location_id)) !== 'goninja' && String(row.email_state) !== 'needs_review',
        })),
      },
    };
  }

  const id = assertUuid(input.parts[3] || '');
  const row = await reviewRow(input.pool, id);
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const action = input.parts[4];

  if (action === 'approve') {
    if (partyBrand(String(row.location_id)) === 'goninja') {
      throw new CrmError(409, 'not_lvlup', 'Go Ninja party emails do not use this approval.');
    }
    if (!row.short_url) throw new CrmError(409, 'need_link', 'Save the short link before approval.');
    const to = String(input.body.to || '').trim();
    const shortLink = String(input.body.shortLink || '').trim();
    const content = String(input.body.content || '');
    const expected = confirmationContent(row, String(row.short_url));
    if (to !== String(row.host_email || '') || shortLink !== String(row.short_url) || content !== expected) {
      throw new CrmError(409, 'approval_stale', 'Approve the current recipient, link, and content.');
    }
    await input.pool.query(
      `update crm_party_concierge
          set approved_by = $2, approved_at = now(), approved_to = $3, approved_link = $4, approved_content = $5, updated_at = now()
        where booking_id = $1`,
      [id, owner.email, to, shortLink, content],
    );
    await input.pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       values ($1, 'party_email_approve', 'party', $2, $3, $4::jsonb)`,
      [owner.email, id, row.location_id, JSON.stringify({ to, shortLink })],
    );
    return { status: 200, body: { approved: true } };
  }

  if (String(row.email_state) !== 'needs_review') {
    throw new CrmError(409, 'not_in_review', 'Only a party waiting for review can be resolved this way.');
  }
  if (action === 'mark-sent') {
    if (input.body.confirmSent !== true) throw new CrmError(400, 'confirm_required', 'Confirm that the host already received the email.');
    await input.pool.query(
      `update crm_party_concierge
          set email_state = 'sent', status = 'done', emailed_at = coalesce(emailed_at, now()), email_error = null, updated_at = now()
        where booking_id = $1 and email_state = 'needs_review'`,
      [id],
    );
    await input.pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'party_email_mark_sent', 'party', $2, $3)`,
      [owner.email, id, row.location_id],
    );
    return { status: 200, body: { sent: true, retry: false } };
  }
  if (action === 'allow-retry') {
    if (input.body.confirmNotSent !== true) throw new CrmError(400, 'confirm_required', 'Confirm that the host was not emailed.');
    await input.pool.query(
      `update crm_party_concierge
          set email_state = 'failed', status = 'failed', claimed_until = now(), claim_token = null, updated_at = now()
        where booking_id = $1 and email_state = 'needs_review'`,
      [id],
    );
    await input.pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'party_email_allow_retry', 'party', $2, $3)`,
      [owner.email, id, row.location_id],
    );
    return { status: 200, body: { sent: false, retry: true } };
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
