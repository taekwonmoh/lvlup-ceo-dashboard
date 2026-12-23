/**
 * Live staff desk reads. Today, Vital Stats, class sessions, events, and leads
 * come from CRM PROD tables. Missing history is 0, never a sample figure.
 * Read-only. Nothing here charges, sends, or writes.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { SqlPool } from './query.ts';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAID_SKIP = `lower(coalesce(status, '')) not in ('failed', 'declined', 'void', 'voided', 'refunded', 'cancelled', 'canceled', 'error')`;

export function isDeskLivePath(method: string, parts: string[]): boolean {
  if (method !== 'GET' || parts[0] !== 'v1') return false;
  if (parts[1] === 'desk' && parts.length === 3 && (parts[2] === 'today' || parts[2] === 'events' || parts[2] === 'leads')) return true;
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && (parts.length === 3 || (parts.length === 5 && parts[4] === 'roster'))) return true;
  return false;
}

function missingSchema(err: unknown): boolean {
  const pg = err as { code?: string };
  return pg.code === '42P01' || pg.code === '42703';
}

function schoolScope(actor: Actor, locationId?: string | null): string[] | null {
  const requested = String(locationId || '').trim();
  if (requested && requested !== 'all') {
    if (!isLocationId(requested) || !canSeeLocation(actor, requested)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    return [requested];
  }
  if (actor.role === 'admin' && actor.locationIds.length === 0) return null;
  return actor.locationIds;
}

function monthWindow(asOf: string): { start: string; nextStart: string } {
  const [y, m] = asOf.split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nextStart = `${ny}-${String(nm).padStart(2, '0')}-01`;
  return { start, nextStart };
}

function addMonths(isoMonthStart: string, delta: number): string {
  const [y, m] = isoMonthStart.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function monthKeys(asOf: string, count: number): string[] {
  const start = monthWindow(asOf).start;
  const keys: string[] = [];
  for (let i = count - 1; i >= 0; i--) keys.push(addMonths(start, -i).slice(0, 7));
  return keys;
}

async function safeQuery(pool: SqlPool, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  try {
    const res = await pool.query(sql, params);
    return res.rows;
  } catch (err) {
    if (missingSchema(err)) return [];
    throw err;
  }
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function dayOf(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

async function revenueCents(pool: SqlPool, scope: string[] | null, start: string, end: string): Promise<number> {
  const imported = await safeQuery(
    pool,
    `select coalesce(sum(amount_cents), 0)::bigint as cents
       from imported_payments
      where ($1::text[] is null or location_id = any ($1::text[]))
        and paid_on >= $2::date and paid_on < $3::date
        and ${PAID_SKIP}`,
    [scope, start, end],
  );
  const live = await safeQuery(
    pool,
    `select coalesce(sum(c.amount_cents), 0)::bigint as cents
       from charges c
       join invoices i on i.id = c.invoice_id
      where c.status = 'approved'
        and i.shadow = false
        and ($1::text[] is null or i.location_id = any ($1::text[]))
        and (c.created_at at time zone 'America/Chicago')::date >= $2::date
        and (c.created_at at time zone 'America/Chicago')::date < $3::date`,
    [scope, start, end],
  );
  return num(imported[0]?.cents) + num(live[0]?.cents);
}

async function headcount(pool: SqlPool, scope: string[] | null): Promise<number> {
  const rows = await safeQuery(
    pool,
    `select count(distinct mm.member_id)::int as headcount
       from memberships m
       join membership_members mm on mm.membership_id = m.id
      where m.status in ('active', 'past_due')
        and ($1::text[] is null or m.location_id = any ($1::text[]))`,
    [scope],
  );
  return num(rows[0]?.headcount);
}

async function countWhere(pool: SqlPool, sql: string, params: unknown[]): Promise<number> {
  const rows = await safeQuery(pool, sql, params);
  return num(rows[0]?.n);
}

export async function deskToday(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const asOf = DATE_RE.test(search.get('asOf') || '') ? String(search.get('asOf')) : chicagoToday();
  const scope = schoolScope(actor, search.get('locationId'));
  const window = monthWindow(asOf);
  const showRevenue = !actor.access || actor.access.revenue === true;
  const weekStart = asOf; // trials this week counted from imported + live leads below

  const [
    members,
    revenue,
    classesToday,
    attendanceToday,
    recentCheckins,
    leadCount,
    importedLeadCount,
    trialsThisWeek,
  ] = await Promise.all([
    headcount(pool, scope),
    showRevenue ? revenueCents(pool, scope, window.start, window.nextStart) : Promise.resolve(null),
    countWhere(
      pool,
      `select count(*)::int as n from class_sessions
        where status = 'scheduled'
          and ($1::text[] is null or location_id = any ($1::text[]))
          and (starts_at at time zone 'America/Chicago')::date = $2::date`,
      [scope, asOf],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from imported_checkins
        where checkin_on = $2::date
          and ($1::text[] is null or location_id = any ($1::text[]))`,
      [scope, asOf],
    ),
    safeQuery(
      pool,
      `select ic.checkin_on, ic.class_name, ic.location_id, m.first_name, m.last_name
         from imported_checkins ic
         join members m on m.id = ic.member_id
        where ($1::text[] is null or ic.location_id = any ($1::text[]))
        order by ic.checkin_on desc, ic.imported_at desc
        limit 12`,
      [scope],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from leads
        where pipeline_status = 'new'
          and ($1::text[] is null or location_id = any ($1::text[]))`,
      [scope],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from imported_leads
        where ($1::text[] is null or location_id = any ($1::text[]))`,
      [scope],
    ),
    countWhere(
      pool,
      `select count(*)::int as n from leads
        where pipeline_status in ('trial_booked', 'trial_attended')
          and ($1::text[] is null or location_id = any ($1::text[]))
          and coalesce(trial_on, created_at::date) >= ($2::date - 6)
          and coalesce(trial_on, created_at::date) <= $2::date`,
      [scope, weekStart],
    ),
  ]);

  const months = monthKeys(asOf, 12);
  const trendStart = months[0] + '-01';
  const trendEnd = window.nextStart;
  const revenueByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char(paid_on, 'YYYY-MM') as month, coalesce(sum(amount_cents), 0)::bigint as cents
         from imported_payments
        where ($1::text[] is null or location_id = any ($1::text[]))
          and paid_on >= $2::date and paid_on < $3::date
          and ${PAID_SKIP}
        group by 1`,
      [scope, trendStart, trendEnd],
    )
    : [];
  const liveByMonth = showRevenue
    ? await safeQuery(
      pool,
      `select to_char((c.created_at at time zone 'America/Chicago'), 'YYYY-MM') as month,
              coalesce(sum(c.amount_cents), 0)::bigint as cents
         from charges c
         join invoices i on i.id = c.invoice_id
        where c.status = 'approved'
          and i.shadow = false
          and ($1::text[] is null or i.location_id = any ($1::text[]))
          and (c.created_at at time zone 'America/Chicago')::date >= $2::date
          and (c.created_at at time zone 'America/Chicago')::date < $3::date
        group by 1`,
      [scope, trendStart, trendEnd],
    )
    : [];
  const enrolledByMonth = await safeQuery(
    pool,
    `select to_char(started_on, 'YYYY-MM') as month, count(*)::int as n
       from memberships
      where ($1::text[] is null or location_id = any ($1::text[]))
        and started_on >= $2::date and started_on < $3::date
      group by 1`,
    [scope, trendStart, trendEnd],
  );
  const canceledByMonth = await safeQuery(
    pool,
    `select to_char(canceled_on, 'YYYY-MM') as month, count(*)::int as n
       from members
      where status = 'cancelled'
        and canceled_on is not null
        and ($1::text[] is null or location_id = any ($1::text[]))
        and canceled_on >= $2::date and canceled_on < $3::date
      group by 1`,
    [scope, trendStart, trendEnd],
  );
  const trialsByMonth = await safeQuery(
    pool,
    `select to_char(coalesce(trial_on, created_at::date), 'YYYY-MM') as month, count(*)::int as n
       from leads
      where pipeline_status in ('trial_booked', 'trial_attended', 'converted')
        and ($1::text[] is null or location_id = any ($1::text[]))
        and coalesce(trial_on, created_at::date) >= $2::date
        and coalesce(trial_on, created_at::date) < $3::date
      group by 1`,
    [scope, trendStart, trendEnd],
  );

  const revenueMap = new Map<string, number>();
  for (const row of revenueByMonth) revenueMap.set(String(row.month), num(row.cents));
  for (const row of liveByMonth) revenueMap.set(String(row.month), (revenueMap.get(String(row.month)) || 0) + num(row.cents));
  const enrolledMap = new Map(enrolledByMonth.map(row => [String(row.month), num(row.n)]));
  const canceledMap = new Map(canceledByMonth.map(row => [String(row.month), num(row.n)]));
  const trialsMap = new Map(trialsByMonth.map(row => [String(row.month), num(row.n)]));

  const series = months.map((key, index) => {
    const newEnrollments = enrolledMap.get(key) || 0;
    const cancels = canceledMap.get(key) || 0;
    const trials = trialsMap.get(key) || 0;
    const activeStudents = index === months.length - 1 ? members : 0;
    const base = activeStudents + cancels;
    return {
      key,
      label: key.slice(5),
      activeStudents,
      revenueCents: revenueMap.get(key) || 0,
      newEnrollments,
      cancels,
      trials,
      attritionPct: base > 0 ? Math.round((cancels / base) * 1000) / 10 : 0,
      conversionPct: trials > 0 ? Math.round((newEnrollments / trials) * 1000) / 10 : 0,
    };
  });

  const schools = await safeQuery(
    pool,
    `select m.location_id, count(distinct mm.member_id)::int as members
       from memberships m
       join membership_members mm on mm.membership_id = m.id
      where m.status in ('active', 'past_due')
        and ($1::text[] is null or m.location_id = any ($1::text[]))
      group by m.location_id
      order by m.location_id`,
    [scope],
  );

  return {
    status: 200,
    body: {
      enabled: true,
      source: 'crm',
      sample: false,
      live: true,
      asOf,
      month: window.start.slice(0, 7),
      revenueCents: revenue,
      headcount: members,
      classesToday,
      attendanceToday,
      trialsThisWeek,
      leads: leadCount + importedLeadCount,
      recentCheckins: recentCheckins.map(row => ({
        date: dayOf(row.checkin_on),
        className: row.class_name ? String(row.class_name) : '',
        locationId: String(row.location_id || ''),
        firstName: String(row.first_name || ''),
        lastName: String(row.last_name || ''),
      })),
      schools: schools.map(row => ({
        locationId: String(row.location_id),
        members: num(row.members),
      })),
      months: series,
      charges: false,
    },
  };
}

export async function deskSessions(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const asOf = DATE_RE.test(search.get('asOf') || '') ? String(search.get('asOf')) : chicagoToday();
  const from = DATE_RE.test(search.get('from') || '') ? String(search.get('from')) : asOf;
  const through = DATE_RE.test(search.get('through') || '') ? String(search.get('through')) : from;
  const scope = schoolScope(actor, search.get('locationId'));
  const rows = await safeQuery(
    pool,
    `select cs.id, cs.location_id, cs.title, cs.starts_at, cs.ends_at, cs.capacity, cs.status,
            coalesce(cs.substitute_instructor, ct.instructor) as instructor,
            (select count(*)::int from bookings b
              where b.session_id = cs.id and coalesce(b.status, 'booked') in ('booked', 'waitlist')) as booked
       from class_sessions cs
       left join class_templates ct on ct.id = cs.template_id
      where ($1::text[] is null or cs.location_id = any ($1::text[]))
        and (cs.starts_at at time zone 'America/Chicago')::date >= $2::date
        and (cs.starts_at at time zone 'America/Chicago')::date <= $3::date
      order by cs.starts_at, cs.title`,
    [scope, from, through],
  );
  const sessions = rows.map(row => {
    const starts = row.starts_at instanceof Date ? row.starts_at : new Date(String(row.starts_at));
    const ends = row.ends_at instanceof Date ? row.ends_at : new Date(String(row.ends_at));
    const chicago = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(starts);
    const part = (type: string) => chicago.find(item => item.type === type)?.value || '';
    const date = `${part('year')}-${part('month')}-${part('day')}`;
    const time = `${part('hour')}:${part('minute')}`;
    const dur = Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime())
      ? 50
      : Math.max(1, Math.round((ends.getTime() - starts.getTime()) / 60000));
    return {
      id: String(row.id),
      locationId: String(row.location_id),
      title: String(row.title || ''),
      date,
      time,
      dur,
      capacity: num(row.capacity),
      booked: num(row.booked),
      status: String(row.status || 'scheduled'),
      instructor: row.instructor ? String(row.instructor) : '',
      program: String(row.location_id).startsWith('goninja') ? 'Go Ninja' : 'Taekwondo',
    };
  });
  return { status: 200, body: { sessions, from, through, charges: false, sample: false } };
}

export async function deskSessionRoster(pool: SqlPool, actor: Actor | null, sessionId: string): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const session = await safeQuery(pool, `select id, location_id, title from class_sessions where id = $1`, [sessionId]);
  if (!session[0]) throw new CrmError(404, 'not_found', 'Not found.');
  const locationId = String(session[0].location_id);
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const rows = await safeQuery(
    pool,
    `select b.id, b.status, b.kind,
            coalesce(m.first_name, l.child_name, l.first_name, '') as first_name,
            coalesce(m.last_name, l.last_name, '') as last_name
       from bookings b
       left join members m on m.id = b.member_id
       left join leads l on l.id = b.lead_id
      where b.session_id = $1
        and coalesce(b.status, 'booked') <> 'cancelled'
      order by 4, 5`,
    [sessionId],
  );
  return {
    status: 200,
    body: {
      sessionId,
      locationId,
      title: String(session[0].title || ''),
      roster: rows.map(row => ({
        id: String(row.id),
        status: String(row.status || 'booked'),
        kind: String(row.kind || 'member'),
        firstName: String(row.first_name || ''),
        lastName: String(row.last_name || ''),
      })),
      charges: false,
    },
  };
}

export async function deskEvents(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const scope = schoolScope(actor, search.get('locationId'));
  const rows = await safeQuery(
    pool,
    `select id, location_id, name, event_type, starts_on, ends_on, start_time, end_time,
            description, brand, capacity, price_cents, member_price_cents, non_member_price_cents,
            photo_url, featured, hidden_from_students, spots_display, rank_advancement, tournament,
            slug, published, registered, all_schools
       from events
      where ($1::text[] is null or location_id = any ($1::text[]) or all_schools = true or location_id is null)
      order by featured desc, starts_on nulls last, name`,
    [scope],
  );
  const events = rows
    .filter(row => {
      if (!scope) return true;
      if (row.all_schools === true || row.location_id == null) return true;
      return scope.includes(String(row.location_id));
    })
    .map(row => ({
      id: String(row.id),
      title: String(row.name || ''),
      name: String(row.name || ''),
      type: String(row.event_type || 'other'),
      eventType: String(row.event_type || 'other'),
      date: dayOf(row.starts_on),
      endDate: dayOf(row.ends_on) || dayOf(row.starts_on),
      time: row.start_time ? String(row.start_time).slice(0, 5) : '',
      endTime: row.end_time ? String(row.end_time).slice(0, 5) : '',
      locationId: row.location_id ? String(row.location_id) : '',
      brand: row.brand ? String(row.brand) : '',
      blurb: row.description ? String(row.description) : '',
      capacity: row.capacity == null ? null : num(row.capacity),
      registered: num(row.registered),
      memberPriceCents: num(row.member_price_cents ?? row.price_cents),
      nonMemberPriceCents: num(row.non_member_price_cents ?? row.price_cents),
      photo: row.photo_url ? String(row.photo_url) : '',
      photoUrl: row.photo_url ? String(row.photo_url) : '',
      featured: row.featured === true,
      hiddenFromStudents: row.hidden_from_students === true,
      rankAdvancement: row.rank_advancement === true,
      tournament: row.tournament === true,
      slug: row.slug ? String(row.slug) : '',
      published: row.published !== false,
      allSchools: row.all_schools === true || row.location_id == null,
    }));
  return { status: 200, body: { events, persisted: true, charges: false, sample: false } };
}

export async function deskLeads(pool: SqlPool, actor: Actor | null, search: URLSearchParams): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const scope = schoolScope(actor, search.get('locationId'));
  const live = await safeQuery(
    pool,
    `select id, location_id, pipeline_status, child_name, first_name, last_name, source, trial_on, created_at
       from leads
      where ($1::text[] is null or location_id = any ($1::text[]))
      order by created_at desc
      limit 500`,
    [scope],
  );
  const imported = await safeQuery(
    pool,
    `select gymdesk_lead_id, location_id, child_name, source, status, trial_on
       from imported_leads
      where ($1::text[] is null or location_id = any ($1::text[]))
      order by trial_on desc nulls last
      limit 500`,
    [scope],
  );
  const rows = [
    ...live.map(row => ({
      id: String(row.id),
      sourceKind: 'lead',
      locationId: String(row.location_id),
      status: String(row.pipeline_status || 'new'),
      first: String(row.child_name || row.first_name || 'Lead'),
      last: String(row.last_name || ''),
      source: String(row.source || ''),
      trialOn: row.trial_on ? dayOf(row.trial_on) : null,
    })),
    ...imported.map(row => ({
      id: 'imported-' + String(row.location_id) + '-' + String(row.gymdesk_lead_id),
      sourceKind: 'imported',
      locationId: String(row.location_id),
      status: String(row.status || 'new'),
      first: String(row.child_name || 'Lead'),
      last: '',
      source: String(row.source || ''),
      trialOn: row.trial_on ? dayOf(row.trial_on) : null,
    })),
  ];
  return { status: 200, body: { leads: rows, charges: false, sample: false } };
}

export async function handleDeskLive(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const { parts, search, actor, pool } = input;
  if (parts[1] === 'desk' && parts[2] === 'today') return deskToday(pool, actor, search);
  if (parts[1] === 'desk' && parts[2] === 'events') return deskEvents(pool, actor, search);
  if (parts[1] === 'desk' && parts[2] === 'leads') return deskLeads(pool, actor, search);
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && parts.length === 3) return deskSessions(pool, actor, search);
  if (parts[1] === 'schedule' && parts[2] === 'sessions' && parts[4] === 'roster') {
    return deskSessionRoster(pool, actor, parts[3] || '');
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
