/**
 * The Go Ninja party playbook checklist, saved on each party booking.
 *
 *   GET   /v1/parties/bookings/:id/checklist
 *   PATCH /v1/parties/bookings/:id/checklist
 *   POST  /v1/parties/bookings/:id/checklist/complete
 *   POST  /v1/parties/bookings/:id/checklist/steps/:key
 *   PATCH /v1/parties/bookings/:id/checklist/steps/:key
 *   POST  /v1/parties/bookings/:id/checklist/steps/:key/undo
 *
 * Switch: crm_feature_flags.party_checklist, default off. The Worker needs no new binding.
 * Slack summary: crm_feature_flags.party_checklist_slack, default off. There is no
 * party Slack post path in the CRM, so a completion never posts.
 *
 * Any staff login with a grant for the party's Go Ninja location may use it,
 * including an instructor. The server stamps the signed-in staff name and time.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { auditParty } from './party-orders.ts';
import { isCanceled, loadParty, type PartyRow } from './party-guests.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';

type Db = Pick<Sql, 'query'>;
type Answer = { status: number; body: Record<string, unknown> };

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const notFound = () => refuse(404, 'not_found', 'That party was not found.');

export type ChecklistStep = {
  n: number;
  key: string;
  t: string;
  d?: string;
  extra?: { label: string; type: string };
  lp?: boolean;
};

export type ChecklistSection = {
  id: string;
  label: string;
  hasLastParty?: boolean;
  steps: ChecklistStep[];
};

/** Copied from goninja-website party.html SECTIONS, except step 4. */
export const PARTY_CHECKLIST_SECTIONS: ChecklistSection[] = [
  {
    id: 'pre', label: 'Pre-Party Setup',
    steps: [
      { n: 1, key: '1', t: 'Clock in on Homebase App', d: 'Open Homebase and clock in to track attendance.', extra: { label: 'Time Clocked In', type: 'time' } },
      { n: 2, key: '2', t: 'Put on Go Ninja Party Host Nametag & Lanyard' },
      { n: 3, key: '3', t: 'Clean/Tidy Gym, Party Room & Bathrooms', d: 'Prioritize cleanliness throughout. Clean and sanitize the gym, party room, and bathrooms.' },
      { n: 4, key: '4', t: 'Pull up the party in the CRM', d: 'Pull up the party in the CRM, Go Ninja, Parties.' },
      { n: 5, key: '5', t: 'Turn on CLEAN Party Music Playlist', d: 'Open Spotify and use the GoNinja Birthday Parties playlist on the iPad.' },
      { n: 6, key: '6', t: 'Set Up TV & Queue Safety Video', d: 'Turn on TV, open YouTube, go to Library, and cue the Ninja Safety Video to the start. Leave it paused — you\'ll press play once all guests have arrived.' },
      { n: 7, key: '7', t: 'Host Onboarding', d: 'Review the scheduled party details, timeline, and theme.' },
      { n: 8, key: '8', t: 'Set Up Obstacle Course', d: 'Set up a course on the mat area for guests to use before safety rules are explained.' },
    ],
  },
  {
    id: 'host', label: 'Host Family Arrival',
    steps: [
      { n: 9, key: '9', t: 'Greet the Party Host Family', d: '15 minutes before start. Approach warmly and offer assistance with belongings.' },
      { n: 10, key: '10', t: 'Identify Birthday Ninja & Wish Them Happy Birthday', d: 'Gift a FREE pair of GoNinja grip socks. Offer the family 20% off retail — day of party only.' },
      { n: 11, key: '11', t: 'Determine Schedule', d: 'Ask parents about time allocation in the party room, any extra deliveries or activities, and whether they want to do the ninja sword cake cutting.' },
    ],
  },
  {
    id: 'guests', label: 'Guest Arrival',
    steps: [
      { n: 12, key: '12', t: 'Welcome Guests & Check Them In', d: 'Verify guests on the roster or direct them to sign in via QR code. Have guests remove shoes and play on the mat area while others arrive.' },
    ],
  },
  {
    id: 'activities', label: 'Party Activities',
    steps: [
      { n: 13, key: '13', t: 'Play Safety Video', d: 'Press play on the queued Ninja Safety Video.' },
      { n: 14, key: '14', t: 'Introduce the Birthday Ninja', d: 'Present them with the Ninja Headband.' },
      { n: 15, key: '15', t: 'Engage with Kids & Parents — No Phones', d: 'Use the Go Ninja phone to take photos and videos.' },
      { n: 16, key: '16', t: 'Group Photo Before Cake Time', d: 'Take the photo at the Climbing Wall or GoNinja Sign.' },
    ],
  },
  {
    id: 'cake', label: 'Cake Time & Post-Party',
    steps: [
      { n: 17, key: '17', t: 'Assist in Party Room', d: 'Offer help to parents. Sanitize the ninja sword after cake cutting if used.' },
      { n: 18, key: '18', t: 'Announce 3-Minute Warning Before Party Ends', d: 'Start having guests get their shoes on.' },
      { n: 19, key: '19', t: 'Hand Parents Thank You Coupons' },
      { n: 20, key: '20', t: 'Assist with Cleanup & Loading Supplies', d: 'Charge for additional guests if necessary using the Square terminal.' },
    ],
  },
  {
    id: 'cleanup', label: 'Post-Party Cleanup', hasLastParty: true,
    steps: [
      { n: 21, key: '21', t: 'Clean Up and Reset', d: 'Empty trash bins and replace bags. Set fresh tablecloths on table. Vacuum mats and entrance areas.' },
      { n: 22, key: '22', t: 'Last Party of the Day Tasks', d: 'Empty all trash bins. Scrub mats with mat mop in sprayer. Reset tables with new tablecloths and paper (Friday & Saturday only).', lp: true },
      { n: 23, key: '23', t: 'Post Group Photo & SOP Checklist on Slack' },
      { n: 24, key: '24', t: 'Clock Out on Homebase App', d: 'End your shift by clocking out in the Homebase App.' },
    ],
  },
];

export const PARTY_CHECKLIST_STEPS = PARTY_CHECKLIST_SECTIONS.flatMap(section => section.steps);
const STEP_BY_KEY = new Map(PARTY_CHECKLIST_STEPS.map(step => [step.key, step]));

export function requiredStepKeys(lastParty: boolean): string[] {
  return PARTY_CHECKLIST_STEPS.filter(step => lastParty || !step.lp).map(step => step.key);
}

type StaffStamp = { id: string | null; name: string };

async function staffStamp(db: Db, actor: Actor): Promise<StaffStamp> {
  const row = (await db.query(
    `select id::text as id, coalesce(nullif(btrim(name), ''), email) as name
       from staff_users where lower(email) = lower($1) limit 1`,
    [actor.email],
  )).rows[0];
  return { id: row?.id ?? null, name: String(row?.name || actor.email) };
}

async function myParty(pool: Db, actor: Actor, id: string): Promise<PartyRow> {
  const party = isUuid(id) ? await loadParty(pool, 'id', id) : null;
  if (!party || !party.location_id.startsWith('goninja') || !canSeeLocation(actor, party.location_id)) throw notFound();
  return party;
}

async function switchOn(db: Db): Promise<boolean> {
  return featureOn(db, 'party_checklist');
}

function needOn(on: boolean) {
  if (!on) throw refuse(409, 'checklist_off', 'The party checklist is not turned on.');
}

function readStepKey(value: unknown): string {
  const key = String(value || '');
  if (!STEP_BY_KEY.has(key)) throw refuse(400, 'bad_step', 'That checklist step was not found.');
  return key;
}

function clip(value: unknown, max: number): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw refuse(400, 'too_long', `Keep this to ${max} characters.`);
  return text;
}

function readTip(body: Record<string, unknown>): number | null | undefined {
  if (!('tipCents' in body) && !('tip' in body)) return undefined;
  if (body.tipCents == null && (body.tip == null || body.tip === '')) return null;
  if (body.tipCents != null) {
    const cents = Number(body.tipCents);
    if (!Number.isInteger(cents) || cents < 0 || cents > 1_000_000) throw refuse(400, 'bad_tip', 'Enter the tip in cents.');
    return cents;
  }
  const raw = String(body.tip).trim().replace(/^\$/, '');
  if (!raw) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw refuse(400, 'bad_tip', 'Enter the tip as dollars, like 20 or 20.00.');
  return Math.round(Number(raw) * 100);
}

function readIncident(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw refuse(400, 'bad_incident', 'The incident report is not in the right shape.');
  const row = value as Record<string, unknown>;
  return {
    occurred: row.occurred === true,
    who: clip(row.who, 120) || '',
    what: clip(row.what, 1000) || '',
    firstAid: row.firstAid === true,
    parentNotified: row.parentNotified === true,
    managerNotified: row.managerNotified === true,
  };
}

async function ensureRun(client: Db, bookingId: string): Promise<string> {
  const existing = (await client.query(`select id from party_checklist_runs where booking_id = $1`, [bookingId])).rows[0];
  if (existing) return String(existing.id);
  return String((await client.query(
    `insert into party_checklist_runs (booking_id) values ($1) returning id`,
    [bookingId],
  )).rows[0].id);
}

async function loadRun(db: Db, bookingId: string) {
  return (await db.query(`select * from party_checklist_runs where booking_id = $1`, [bookingId])).rows[0] || null;
}

async function loadSteps(db: Db, runId: string) {
  return (await db.query(`select * from party_checklist_steps where run_id = $1`, [runId])).rows;
}

function chicagoTime(iso: string | Date | null): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

async function viewOf(db: Db, party: PartyRow, on: boolean): Promise<Record<string, unknown>> {
  if (!on) return { on: false, bookingId: party.id, locationId: party.location_id };
  const run = await loadRun(db, party.id);
  const steps = run ? await loadSteps(db, run.id) : [];
  const byKey = new Map(steps.map(row => [String(row.step_key), row]));
  const lastParty = run?.last_party === true;
  const required = requiredStepKeys(lastParty);
  const done = required.filter(key => byKey.get(key)?.initialed_at);
  const sections = PARTY_CHECKLIST_SECTIONS.map(section => ({
    id: section.id,
    label: section.label,
    hasLastParty: section.hasLastParty === true,
    steps: section.steps.map(step => {
      const row = byKey.get(step.key);
      const initialed = !!row?.initialed_at;
      return {
        n: step.n,
        key: step.key,
        title: step.t,
        description: step.d || null,
        extra: step.extra || null,
        lastPartyOnly: step.lp === true,
        required: lastParty || !step.lp,
        initialed,
        initialedBy: initialed ? row.initialed_by : null,
        initialedName: initialed ? row.initialed_name : null,
        initialedAt: initialed ? new Date(row.initialed_at).toISOString() : null,
        initialedAtText: initialed ? chicagoTime(row.initialed_at) : null,
        note: row?.note || '',
        extraValue: row?.extra || '',
      };
    }),
  }));
  const incident = run?.incident && typeof run.incident === 'object' ? run.incident : {};
  return {
    on: true,
    bookingId: party.id,
    locationId: party.location_id,
    status: isCanceled(party) ? 'canceled' : 'booked',
    lastParty,
    tipCents: run?.tip_cents ?? null,
    incident: {
      occurred: incident.occurred === true,
      who: incident.who || '',
      what: incident.what || '',
      firstAid: incident.firstAid === true,
      parentNotified: incident.parentNotified === true,
      managerNotified: incident.managerNotified === true,
    },
    suppliesLow: run?.supplies_low || '',
    partyStartedAt: run?.party_started_at ? new Date(run.party_started_at).toISOString() : null,
    photoSkipped: run?.photo_skipped === true,
    photoTodo: 'Party group photos are not stored yet. Skip the photo, or keep it on the Go Ninja phone.',
    completedAt: run?.completed_at ? new Date(run.completed_at).toISOString() : null,
    completedBy: run?.completed_by_name || null,
    done: done.length,
    required: required.length,
    sections,
    slack: { sent: false, switchOn: await featureOn(db, 'party_checklist_slack') },
  };
}

function needOpen(party: PartyRow) {
  if (isCanceled(party)) throw refuse(409, 'canceled', 'This party is canceled. The checklist cannot be changed.');
}

export async function handlePartyChecklist(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  pool: SqlPool;
  actor: Actor;
}): Promise<Answer> {
  const { method, parts, body, pool, actor } = input;
  const bookingId = parts[3];
  const party = await myParty(pool, actor, bookingId);
  const on = await switchOn(pool);
  const tail = parts.slice(4);

  if (method === 'GET' && tail.length === 1 && tail[0] === 'checklist') {
    return { status: 200, body: await viewOf(pool, party, on) };
  }

  needOn(on);
  needOpen(party);

  if (method === 'PATCH' && tail.length === 1 && tail[0] === 'checklist') {
    return withTx(pool, async client => {
      const runId = await ensureRun(client, party.id);
      const tip = readTip(body);
      const incident = readIncident(body.incident);
      const supplies = 'suppliesLow' in body ? clip(body.suppliesLow, 2000) : undefined;
      const lastParty = 'lastParty' in body ? body.lastParty === true : undefined;
      const photoSkipped = 'photoSkipped' in body ? body.photoSkipped === true : undefined;
      await client.query(
        `update party_checklist_runs set
            last_party = coalesce($2, last_party),
            tip_cents = case when $3::boolean then $4 else tip_cents end,
            incident = coalesce($5::jsonb, incident),
            supplies_low = case when $6::boolean then $7 else supplies_low end,
            photo_skipped = coalesce($8, photo_skipped),
            completed_at = case when $2 is true and last_party is not true then null else completed_at end,
            completed_by = case when $2 is true and last_party is not true then null else completed_by end,
            completed_by_name = case when $2 is true and last_party is not true then null else completed_by_name end,
            updated_at = now()
          where id = $1`,
        [runId, lastParty ?? null, tip !== undefined, tip ?? null, incident ? JSON.stringify(incident) : null, supplies !== undefined, supplies, photoSkipped ?? null],
      );
      await auditParty(client, party.id, party.location_id, actor.email, 'party_checklist_saved', 'Saved the party checklist details.', {
        lastParty: lastParty ?? null, tipCents: tip ?? null,
      });
      return { status: 200, body: await viewOf(client, party, true) };
    });
  }

  if (method === 'POST' && tail.length === 2 && tail[0] === 'checklist' && tail[1] === 'complete') {
    return withTx(pool, async client => {
      const runId = await ensureRun(client, party.id);
      const run = (await client.query(`select last_party from party_checklist_runs where id = $1`, [runId])).rows[0];
      const required = requiredStepKeys(run.last_party === true);
      const done = new Set((await client.query(
        `select step_key from party_checklist_steps where run_id = $1 and initialed_at is not null`,
        [runId],
      )).rows.map(row => String(row.step_key)));
      const missing = required.filter(key => !done.has(key));
      if (missing.length) throw refuse(409, 'incomplete', `Initial every required step first. Still open: ${missing.join(', ')}.`);
      const who = await staffStamp(client, actor);
      await client.query(
        `update party_checklist_runs set completed_at = now(), completed_by = $2, completed_by_name = $3, updated_at = now() where id = $1`,
        [runId, who.id, who.name],
      );
      await auditParty(client, party.id, party.location_id, actor.email, 'party_checklist_completed', `Completed the party checklist as ${who.name}.`, {
        lastParty: run.last_party === true, slack: false,
      });
      const view = await viewOf(client, party, true);
      return { status: 200, body: { ...view, slack: { sent: false, switchOn: await featureOn(client, 'party_checklist_slack'), reason: 'no_party_slack_path' } } };
    });
  }

  if (tail[0] === 'checklist' && tail[1] === 'steps' && tail[2]) {
    const key = readStepKey(tail[2]);
    const step = STEP_BY_KEY.get(key)!;

    if (method === 'POST' && tail.length === 3) {
      return withTx(pool, async client => {
        const runId = await ensureRun(client, party.id);
        const run = (await client.query(`select last_party, party_started_at from party_checklist_runs where id = $1`, [runId])).rows[0];
        if (step.lp && run.last_party !== true) throw refuse(409, 'last_party_off', 'Last Party of the Day Tasks is only required when Last party of the day is on.');
        const who = await staffStamp(client, actor);
        const note = 'note' in body ? clip(body.note, 1000) : undefined;
        const extra = 'extra' in body ? clip(body.extra, 40) : undefined;
        await client.query(
          `insert into party_checklist_steps (run_id, step_key, initialed_by, initialed_name, initialed_at, note, extra)
           values ($1, $2, $3, $4, now(), $5, $6)
           on conflict (run_id, step_key) do update set
             initialed_by = excluded.initialed_by,
             initialed_name = excluded.initialed_name,
             initialed_at = coalesce(party_checklist_steps.initialed_at, excluded.initialed_at),
             note = coalesce($5, party_checklist_steps.note),
             extra = coalesce($6, party_checklist_steps.extra)`,
          [runId, key, who.id, who.name, note ?? null, extra ?? null],
        );
        if (key === '9' && !run.party_started_at) {
          await client.query(`update party_checklist_runs set party_started_at = now(), updated_at = now() where id = $1`, [runId]);
        } else {
          await client.query(`update party_checklist_runs set updated_at = now() where id = $1`, [runId]);
        }
        await auditParty(client, party.id, party.location_id, actor.email, 'party_checklist_initialed', `Initialed step ${key} as ${who.name}.`, { step: key });
        return { status: 200, body: await viewOf(client, party, true) };
      });
    }

    if (method === 'PATCH' && tail.length === 3) {
      return withTx(pool, async client => {
        const runId = await ensureRun(client, party.id);
        const note = 'note' in body ? clip(body.note, 1000) : undefined;
        const extra = 'extra' in body ? clip(body.extra, 40) : undefined;
        await client.query(
          `insert into party_checklist_steps (run_id, step_key, note, extra)
           values ($1, $2, $3, $4)
           on conflict (run_id, step_key) do update set
             note = case when $5::boolean then $3 else party_checklist_steps.note end,
             extra = case when $6::boolean then $4 else party_checklist_steps.extra end`,
          [runId, key, note ?? null, extra ?? null, note !== undefined, extra !== undefined],
        );
        await client.query(`update party_checklist_runs set updated_at = now() where id = $1`, [runId]);
        await auditParty(client, party.id, party.location_id, actor.email, 'party_checklist_noted', `Saved a note on step ${key}.`, { step: key });
        return { status: 200, body: await viewOf(client, party, true) };
      });
    }

    if (method === 'POST' && tail.length === 4 && tail[3] === 'undo') {
      return withTx(pool, async client => {
        const run = await loadRun(client, party.id);
        if (!run) throw refuse(409, 'not_initialed', 'That step is not initialed.');
        const row = (await client.query(
          `select initialed_at from party_checklist_steps where run_id = $1 and step_key = $2`,
          [run.id, key],
        )).rows[0];
        if (!row?.initialed_at) throw refuse(409, 'not_initialed', 'That step is not initialed.');
        await client.query(
          `update party_checklist_steps set initialed_by = null, initialed_name = null, initialed_at = null where run_id = $1 and step_key = $2`,
          [run.id, key],
        );
        await client.query(
          `update party_checklist_runs set completed_at = null, completed_by = null, completed_by_name = null, updated_at = now() where id = $1`,
          [run.id],
        );
        await auditParty(client, party.id, party.location_id, actor.email, 'party_checklist_undone', `Undid step ${key}.`, { step: key });
        return { status: 200, body: await viewOf(client, party, true) };
      });
    }
  }

  throw refuse(404, 'not_found', 'Not found.');
}
