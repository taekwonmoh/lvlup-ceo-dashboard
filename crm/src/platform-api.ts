/**
 * Platform HTTP routes. Charging, QuickBooks, and messages stay dry-run.
 * Public guest routes do not require a token and do not collect phone numbers.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Actor } from './auth.ts';
import { canApproveHolds, platformRoleOf } from './scope.ts';
import { CrmError } from './errors.ts';
import { adsConversionsEnabled, captureWebsiteAttribution, hasAdClick, queueAdStage, saveWebsiteAttribution } from './ads-leads.ts';
import { asDay, chicagoToday } from './dates.ts';
import { attemptCharge, attemptCreateProfile, findCardPayload, type ChargeEnv } from './charge-gate.ts';
import { fetchCustomerProfile, maskStoredProfile, profileReadConfigured } from './authorize.ts';
import { compareShadowDay, type ShadowMember } from './shadow-billing.ts';
import { membershipCadence, merchantAccountFor } from './billing.ts';
import { billingRunGates } from './billing-run.ts';
import { blankMemberIdReport, importAccountBalances, importAttendanceAndRankHistory, importBillingSchedules, importCimLinks, importHouseholdsAndContacts, importStaging, parsePayments, parseStagingImport, type AccountBalancesSummary, type AttendanceRankHistorySummary, type BillingSchedulesSummary, type CimLinksSummary, type HouseholdContactsSummary, type StagingHold, type StagingWaiver } from './import-job.ts';
import { parseGuardiansCsv, parseEmergencyContactsCsv, parseBillingSchedulesCsv, parseBalancesCsv, parseBookingsCsv, parseCheckinsCsv, parseLeadsCsv, parseMemberNotesCsv, parseOptOutsCsv, parsePaymentHistoryCsv, parseProShopCsv, parseRankHistoryCsv, parseWaiverDocumentsCsv } from './gymdesk-export.ts';
import { importGymdeskArchive } from './mig-capture.ts';
import { runMigrationValidation } from './mig-validate.ts';
import { buildSafeToCancelReport, parseArchiveManifest, readSafeToCancelInputs } from './safe-to-cancel.ts';
import { importPaymentCrosswalk, normalizeCimProfiles, profileServesMembershipSql, storeVaultedProfile } from './payment-link.ts';
import type { CimProfile } from './gymdesk.ts';
import { pathAhead } from './journey.ts';
import { dunningSchedule } from './dunning.ts';
import { isAtRisk } from './at-risk.ts';
import { insideGeofence, sessionInCheckinWindow } from './geofence.ts';
import { assertQboOffline, companyForSchool, instructorBill } from './qbo.ts';
import { payoutReport, type PayRule, type TaughtLesson } from './payouts.ts';
import { activeCycle } from './cycles.ts';
import { currentRankOrder } from './current-rank.ts';
import { curriculumForRank, presentLesson } from './curriculum.ts';
import { handleComms } from './comms-routes.ts';
import { advanceReferral, attributeReferral, creditBalance, handleRolloverRoutes } from './rollover-routes.ts';
import { referralCodeFrom } from './referral-bonus.ts';
import { assertMinorGuardian, splitName } from './names.ts';
import { billingStart } from './billing-wave2.ts';
import {
  activeKioskSession,
  consumeSessionCredit,
  familyHasLocationAccess,
  noteFirstCheckin,
  promoteEarliestWaitlist,
} from './schedule-booking.ts';
import { canOverrideRegistrationBlock, classBookingRules, enforceRegistration, getRegistrationEligibility } from './registration-eligibility.ts';
import { assertFamilyHomeSchoolClass } from './home-school.ts';
import { assertUuid } from './query.ts';
import { assertHoldLimits } from './school-settings-read.ts';
import {
  assertBookingWindow,
  assertCancelWindow,
  loadSchoolBookingSettings,
  sessionWindowFromRow,
} from './booking-settings.ts';

export type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  release?: () => void;
};

export type PoolLike = Db & { connect: () => Promise<Db> };

export type PlatformEnv = ChargeEnv & { QBO_ENABLED?: string; ADS_CONVERSIONS_ENABLED?: string };

const PUBLIC = new Set(['packages', 'slots', 'bookings', 'trials']);

export function isPublicPlatformPath(parts: string[]) {
  return parts[0] === 'v1' && parts[1] === 'public';
}

export function isAuthedPlatformPath(parts: string[]) {
  if (parts[0] !== 'v1') return false;
  const head = parts[1];
  if (['roster', 'memberships', 'holds', 'billing', 'ledger', 'payouts', 'qbo', 'private-lessons', 'retail', 'check-ins', 'sessions', 'events', 'parties', 'leads', 'pathways', 'promotions', 'reports', 'automations', 'devices', 'documents', 'messages', 'locations'].includes(head)) {
    return true;
  }
  if (head === 'imports' && parts[2] === 'gymdesk-staging') return true;
  if (head === 'migration' && (parts[2] === 'validate' || parts[2] === 'safe-to-cancel')) return true;
  if (head === 'payment-profiles' && parts[2] === 'accept') return true;
  if (head === 'families' && (parts[3] === 'switcher' || parts[3] === 'timeline' || parts[3] === 'statements' || parts[3] === 'geofence-opt-in' || parts[3] === 'credits')) return true;
  if (head === 'referrals') return true;
  if (head === 'me' && (parts[2] === 'referral' || parts[2] === 'payment-method')) return true;
  if (head === 'members' && ['journey', 'resources', 'eligibility', 'geofence-opt-in', 'documents', 'timeline'].includes(parts[3] || '')) return true;
  if (head === 'bookings' && parts[3] === 'cancel') return true;
  return false;
}

function rejectPhone(body: unknown) {
  if (!body || typeof body !== 'object') return;
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|mobile|sms|tel/i.test(key)) {
        throw new CrmError(400, 'phone_not_accepted', 'This form does not collect phone numbers.');
      }
      walk(child);
    }
  };
  walk(body);
}

function hashKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

function keysMatch(stored: string, given: string) {
  const a = Buffer.from(stored);
  const b = Buffer.from(hashKey(given));
  return a.length === b.length && timingSafeEqual(a, b);
}

function staffSchool(actor: Actor, locationId: string) {
  const role = platformRoleOf(actor);
  if (role === 'family') throw new CrmError(404, 'not_found', 'Not found.');
  if (role !== 'owner' && !actor.locationIds.includes(locationId)) {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  return role;
}

async function withTx<T>(pool: PoolLike, fn: (client: Db) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release?.();
  }
}

export async function handlePlatform(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: unknown;
  pool: PoolLike;
  env: PlatformEnv;
  loadStaging?: () => Promise<{
    membersCsv: string;
    paymentsCsv: string;
    profiles: CimProfile[];
    holds: StagingHold[];
    waivers: StagingWaiver[];
    paymentCrosswalkCsv?: string;
    /** GymDesk household/guardian export (mig-members). Optional; the loader runs only when present. */
    guardiansCsv?: string;
    /** GymDesk emergency-contact export (mig-members). Optional; the loader runs only when present. */
    emergencyContactsCsv?: string;
    /** GymDesk recurring-billing schedule export (mig-schedules). Optional; the loader runs only when present. */
    billingSchedulesCsv?: string;
    /** GymDesk account balance & prepaid credit export (mig-balances). Optional; the loader runs only when present. */
    balancesCsv?: string;
    /**
     * Record the family → CIM profile mapping (mig-cim-link) from `profiles`.
     * Record-only, opt-in: the loader runs only when this is true, so the live
     * route stays byte-identical by default. Never charges and enables no gate.
     */
    linkCimProfiles?: boolean;
    /** GymDesk attendance/check-in export (mig-history). Optional; the loader runs only when present. */
    checkinsCsv?: string;
    /** GymDesk belt/rank-history export (mig-history). Optional; the loader runs only when present. */
    rankHistoryCsv?: string;
    /** GymDesk payment / transaction history (mig-archive). Optional. */
    paymentsHistoryCsv?: string;
    bookingsCsv?: string;
    leadsCsv?: string;
    notesCsv?: string;
    proShopCsv?: string;
    waiverDocumentsCsv?: string;
    optOutsCsv?: string;
    /** Off-git archive manifest JSON for the read-only safe-to-cancel report. */
    archiveManifestJson?: string;
  }>;
  now?: Date;
}): Promise<{ status: number; body: unknown } | null> {
  const { method, parts, search, pool, env } = input;
  const actor = input.actor;
  const now = input.now || new Date();
  rejectPhone(input.body);
  if (findCardPayload(input.body)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  }

  if (isPublicPlatformPath(parts)) return publicRoutes(input);

  if (!isAuthedPlatformPath(parts)) return null;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const role = platformRoleOf(actor);
  const body = (input.body || {}) as Record<string, any>;

  const rolloverHit = await handleRolloverRoutes({ method, parts, search, actor, body, pool });
  if (rolloverHit) return rolloverHit;

  if (method === 'GET' && parts[1] === 'pathways') {
    const pathways = await pool.query(`select code, title, needs_signoff, note from career_pathways order by code`);
    const milestones = await pool.query(`select * from career_milestones order by pathway_code, sort_order`);
    const titles = await pool.query(`select * from career_title_map order by proposed_title`);
    return { status: 200, body: { pathways: pathways.rows, milestones: milestones.rows, proposedTitles: titles.rows } };
  }

  if (method === 'GET' && parts[1] === 'roster') {
    const locationId = search.get('locationId') || '';
    staffSchool(actor, locationId);
    const rows = await pool.query(
      `select m.id, m.first_name, m.last_name, m.family_id, m.location_id, m.status,
              r.name as rank_name, r.canonical_id
       from members m
       left join lateral (
         select rk.name, rk.canonical_id
         from member_rank_events e join ranks rk on rk.id = e.rank_id
         where e.member_id = m.id order by ${currentRankOrder('e', 'rk')} limit 1
       ) r on true
       where m.location_id = $1 order by m.last_name, m.first_name`,
      [locationId],
    );
    const members = rows.rows.map(row => ({
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      familyId: row.family_id,
      locationId: row.location_id,
      status: row.status,
      rankName: row.rank_name,
      canonicalId: role === 'coach' ? undefined : row.canonical_id,
    }));
    return { status: 200, body: { members } };
  }

  if (method === 'GET' && parts[1] === 'members' && parts[3] === 'eligibility') {
    if (role === 'family') throw new CrmError(403, 'forbidden', 'Staff only.');
    const memberId = assertUuid(parts[2]);
    const member = await pool.query(`select id, location_id from members where id = $1`, [memberId]);
    if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const home = String(member.rows[0].location_id || '');
    if (role !== 'owner' && !actor.locationIds.includes(home)) throw new CrmError(404, 'not_found', 'Not found.');
    const school = search.get('locationId') || home;
    if (role !== 'owner' && !actor.locationIds.includes(school)) throw new CrmError(404, 'not_found', 'Not found.');
    const eligibility = await getRegistrationEligibility(pool, memberId, {
      locationId: school,
      asOf: chicagoToday(now),
      ...classBookingRules(await loadSchoolBookingSettings(pool, school), env),
    });
    return {
      status: 200,
      body: {
        allowed: eligibility.allowed,
        reasons: eligibility.reasons,
        amountDue: eligibility.amountDue,
        canOverride: canOverrideRegistrationBlock(actor),
      },
    };
  }

  if (method === 'GET' && parts[1] === 'members' && parts[3] === 'journey') {
    const member = await pool.query(`select id, family_id, location_id from members where id = $1`, [parts[2]]);
    if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const row = member.rows[0];
    if (role === 'family' && !actor.familyIds.includes(row.family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    if (role !== 'family' && role !== 'owner' && !actor.locationIds.includes(row.location_id)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const rank = await pool.query(
      `select rk.canonical_id from member_rank_events e join ranks rk on rk.id = e.rank_id
       where e.member_id = $1 order by ${currentRankOrder('e', 'rk')} limit 1`,
      [parts[2]],
    );
    const ahead = pathAhead(rank.rows[0]?.canonical_id || null);
    const switcher = await pool.query(
      `select id, first_name, last_name, location_id from members where family_id = $1 order by first_name`,
      [row.family_id],
    );
    return { status: 200, body: { ...ahead, switcher: switcher.rows } };
  }

  if (method === 'GET' && parts[1] === 'members' && parts[3] === 'resources') {
    const member = await pool.query(`select id, family_id from members where id = $1`, [parts[2]]);
    if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (role === 'family' && !actor.familyIds.includes(member.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    const rank = await pool.query(
      `select rk.name, p.code as program from member_rank_events e
       join ranks rk on rk.id = e.rank_id join rank_programs p on p.code = rk.program_code
       where e.member_id = $1 order by ${currentRankOrder('e', 'rk')} limit 1`,
      [parts[2]],
    );
    const today = chicagoToday(now);
    if (!rank.rowCount) {
      const cycle = activeCycle(today);
      return { status: 200, body: { lessons: [], cycle: { cycleNo: cycle.cycleNo, theme: cycle.theme }, pushSent: false } };
    }
    const found = curriculumForRank({ program: rank.rows[0].program, rank: rank.rows[0].name, asOf: today });
    const lessons = (found?.sections || []).flatMap(section => section.lessons.map(lesson => presentLesson(lesson)));
    return {
      status: 200,
      body: {
        lessons,
        cycle: found ? { cycleNo: found.cycle.cycleNo, theme: found.cycle.theme } : null,
        pushSent: false,
      },
    };
  }

  if (method === 'POST' && parts[1] === 'devices') {
    if (role !== 'family' && role !== 'owner') throw new CrmError(403, 'forbidden', 'Family only.');
    const guardian = await pool.query(`select id from guardians where email = $1`, [actor.email]);
    if (!guardian.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    await pool.query(
      `insert into device_tokens (guardian_id, platform, token) values ($1, $2, $3)
       on conflict (platform, token) do nothing`,
      [guardian.rows[0].id, body.platform, body.token],
    );
    await pool.query(
      `insert into notification_preferences (guardian_id, rank_updates, class_reminders, billing, marketing)
       values ($1, $2, $3, $4, false)
       on conflict (guardian_id) do update set rank_updates = excluded.rank_updates`,
      [guardian.rows[0].id, !!body.rankUpdates, !!body.classReminders, !!body.billing],
    );
    return { status: 201, body: { registered: true, pushSent: false } };
  }

  if (method === 'POST' && parts[1] === 'promotions' && parts[2] === 'bulk') {
    if (role !== 'owner' && role !== 'school_lead') throw new CrmError(403, 'forbidden', 'School lead only.');
    const created = [];
    for (const item of body.promotions || []) {
      const rank = await pool.query(`select id from ranks where canonical_id = $1`, [item.canonicalId]);
      if (!rank.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      await pool.query(
        `insert into member_rank_events (member_id, rank_id, awarded_on, source) values ($1, $2, $3, 'testing')`,
        [item.memberId, rank.rows[0].id, item.awardedOn || chicagoToday(now)],
      );
      const job = await pool.query(
        `insert into certificate_jobs (member_id, rank_id, status) values ($1, $2, 'not_generated') returning id, status`,
        [item.memberId, rank.rows[0].id],
      );
      created.push({ memberId: item.memberId, certificate: job.rows[0], pdf: null });
    }
    return { status: 201, body: { promotions: created, pdfGenerated: false } };
  }

  if (method === 'POST' && parts[1] === 'sessions' && parts[3] === 'bookings') {
    const session = await pool.query(`select * from class_sessions where id = $1`, [parts[2]]);
    if (!session.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const bookingSettings = await loadSchoolBookingSettings(pool, String(session.rows[0].location_id));
    assertBookingWindow(bookingSettings, sessionWindowFromRow(session.rows[0]), now, actor);
    const memberIds: string[] = body.memberIds || (body.memberId ? [body.memberId] : []);
    const results = [];
    // Check every selected member before any seat is written, so a mixed-school
    // household cannot leave a sibling booked when another child is refused.
    for (const memberId of memberIds) {
      const member = await pool.query(`select id, family_id, location_id from members where id = $1`, [memberId]);
      if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      if (role === 'family' && !actor.familyIds.includes(member.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
      if ((role as string) === 'member' && actor.memberId !== memberId) throw new CrmError(404, 'not_found', 'Not found.');
      assertFamilyHomeSchoolClass(actor, member.rows[0].location_id, session.rows[0].location_id);
    }
    for (const memberId of memberIds) {
      const member = await pool.query(`select id, family_id, location_id from members where id = $1`, [memberId]);
      if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
      if (role === 'family' && !actor.familyIds.includes(member.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
      if ((role as string) === 'member' && actor.memberId !== memberId) throw new CrmError(404, 'not_found', 'Not found.');
      await enforceRegistration(pool, {
        actor,
        memberId,
        locationId: String(session.rows[0].location_id),
        targetKind: 'class',
        targetId: parts[2],
        overrideReason: body.overrideReason ?? body.override_reason,
        asOf: chicagoToday(now),
        ...classBookingRules(bookingSettings, env),
      });
      const booked = await pool.query(
        `select count(*)::int as n from bookings where session_id = $1 and status = 'booked'`,
        [parts[2]],
      );
      const waiting = await pool.query(
        `select count(*)::int as n from bookings where session_id = $1 and status = 'waitlist'`,
        [parts[2]],
      );
      let status = 'booked';
      if (booked.rows[0].n >= session.rows[0].capacity) {
        if (waiting.rows[0].n >= session.rows[0].waitlist_capacity) {
          throw new CrmError(409, 'full', 'That class is full.');
        }
        status = 'waitlist';
      }
      if (status === 'booked') await consumeSessionCredit(pool, memberId, chicagoToday(new Date(session.rows[0].starts_at)));
      const saved = await pool.query(
        `insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, $3) returning id, status`,
        [parts[2], memberId, status],
      );
      results.push(saved.rows[0]);
    }
    return { status: 201, body: { bookings: results } };
  }

  if (method === 'POST' && parts[1] === 'bookings' && parts[3] === 'cancel') {
    const booking = await pool.query(
      `select b.id, b.status, b.session_id, b.member_id, m.family_id, s.location_id, s.starts_at, s.cancel_cutoff_min
       from bookings b
       join members m on m.id = b.member_id
       join class_sessions s on s.id = b.session_id
       where b.id = $1`,
      [parts[2]],
    );
    if (!booking.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (role === 'family' && !actor.familyIds.includes(booking.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    const bookingSettings = await loadSchoolBookingSettings(pool, String(booking.rows[0].location_id));
    assertCancelWindow(bookingSettings, sessionWindowFromRow(booking.rows[0]), now, actor);
    const wasBooked = booking.rows[0].status === 'booked';
    await pool.query(`update bookings set status = 'cancelled' where id = $1`, [parts[2]]);
    let promoted = null;
    if (wasBooked) {
      const seat = await promoteEarliestWaitlist(pool, booking.rows[0].session_id);
      promoted = seat?.id || null;
    }
    return { status: 200, body: { cancelled: true, promotedBookingId: promoted } };
  }

  if (method === 'POST' && parts[1] === 'check-ins' && parts[2] === 'geofence') {
    if (role !== 'family' || !actor.familyIds.includes(body.familyId)) throw new CrmError(404, 'not_found', 'Not found.');
    return { status: 200, body: await checkInFamily(pool, {
      familyId: body.familyId,
      locationId: body.locationId,
      source: 'geofence_auto',
      latitude: body.latitude,
      longitude: body.longitude,
      now,
      requireGeofence: true,
    }) };
  }

  if (method === 'POST' && parts[1] === 'check-ins' && parts[2] === 'family') {
    if (!['qr_scan', 'kiosk', 'manual'].includes(body.source)) throw new CrmError(400, 'bad_source', 'Unknown check-in source.');
    if (role === 'family' && !actor.familyIds.includes(body.familyId)) throw new CrmError(404, 'not_found', 'Not found.');
    if (role !== 'family') staffSchool(actor, body.locationId);
    return { status: 200, body: await checkInFamily(pool, {
      familyId: body.familyId,
      locationId: body.locationId,
      source: body.source,
      latitude: body.latitude,
      longitude: body.longitude,
      now,
      requireGeofence: false,
      sessionId: body.sessionId || null,
    }) };
  }

  if (method === 'POST' && parts[1] === 'members' && parts[3] === 'geofence-opt-in') {
    const member = await pool.query(`select family_id from members where id = $1`, [parts[2]]);
    if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (role === 'family' && !actor.familyIds.includes(member.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    await pool.query(`update members set geofence_checkin_opt_in = $2 where id = $1`, [parts[2], !!body.enabled]);
    return { status: 200, body: { enabled: !!body.enabled } };
  }

  if (method === 'POST' && parts[1] === 'families' && parts[3] === 'geofence-opt-in') {
    if (role === 'family' && !actor.familyIds.includes(parts[2])) throw new CrmError(404, 'not_found', 'Not found.');
    await pool.query(`update families set geofence_checkin_opt_in = $2 where id = $1`, [parts[2], !!body.enabled]);
    return { status: 200, body: { enabled: !!body.enabled } };
  }

  if (method === 'POST' && parts[1] === 'imports' && parts[2] === 'gymdesk-staging') {
    if (role === 'family' || role === 'coach') throw new CrmError(403, 'forbidden', 'Staff only.');
    if (!input.loadStaging) throw new CrmError(403, 'import_local_only', 'Staging import reads fixture files from the job.');
    const fx = await input.loadStaging();
    const parsed = parseStagingImport(fx.membersCsv);
    const summary = await withTx(pool, client => importStaging(client, {
      members: parsed.members,
      profiles: fx.profiles,
      holds: fx.holds,
      waivers: fx.waivers,
      rejected: parsed.rejected,
    }));
    // mig-members: attach households/guardians and emergency contacts when the
    // export carries them. Runs after the member load, in its own transaction.
    // Absent CSVs leave the route exactly as before.
    let households: HouseholdContactsSummary | null = null;
    if (fx.guardiansCsv || fx.emergencyContactsCsv) {
      const guardians = fx.guardiansCsv ? parseGuardiansCsv(fx.guardiansCsv).rows : [];
      const emergencyContacts = fx.emergencyContactsCsv ? parseEmergencyContactsCsv(fx.emergencyContactsCsv).rows : [];
      households = await withTx(pool, client => importHouseholdsAndContacts(client, { guardians, emergencyContacts }));
    }
    // mig-schedules: record the authoritative recurring-billing schedules when the
    // export carries them. Runs after the member load, in its own transaction, and
    // only writes imported_billing_schedules rows — it never touches memberships or
    // any charge path. Absent CSV leaves the route exactly as before.
    let billingSchedules: BillingSchedulesSummary | null = null;
    if (fx.billingSchedulesCsv) {
      const parsedSchedules = parseBillingSchedulesCsv(fx.billingSchedulesCsv);
      billingSchedules = await withTx(pool, client => importBillingSchedules(client, {
        schedules: parsedSchedules.rows,
        parserRejected: parsedSchedules.rejected,
      }));
    }
    // mig-balances: record each imported member's account balance and prepaid
    // credit — the financial opening position — when the export carries them.
    // Runs after the member load, in its own transaction, and only writes
    // imported_account_balances rows. It never charges, never applies a credit,
    // and never touches memberships. Absent CSV leaves the route exactly as before.
    let accountBalances: AccountBalancesSummary | null = null;
    if (fx.balancesCsv) {
      const parsedBalances = parseBalancesCsv(fx.balancesCsv);
      accountBalances = await withTx(pool, client => importAccountBalances(client, {
        balances: parsedBalances.rows,
        parserRejected: parsedBalances.rejected,
      }));
    }
    // mig-cim-link: record each imported member's Authorize.net CIM profile
    // mapping (opaque ids + masked brand/last-4/exp) so cutover billing can later
    // resolve a method, with explicit unlinked outcomes for the rest. Record-only
    // and opt-in — it never writes payment_profiles, never charges, and writing
    // it enables no gate. Absent flag leaves the route exactly as before.
    let cimLinks: CimLinksSummary | null = null;
    if (fx.linkCimProfiles) {
      const normalized = normalizeCimProfiles(fx.profiles);
      cimLinks = await withTx(pool, client => importCimLinks(client, {
        profiles: normalized.profiles,
        parserRejected: normalized.rejected,
      }));
    }
    // mig-history: record each imported member's attendance (check-in) history and
    // belt/rank history when the export carries them. Runs after the member load,
    // in its own transaction, and only writes imported_checkins /
    // imported_first_checkins / imported_rank_history rows — it never touches
    // memberships, member_rank_events, the attendance table, or any charge path.
    // The derived first check-in is recorded for a later gated ops-firstcheckin
    // step, never applied here. Absent CSVs leave the route exactly as before.
    let attendanceRankHistory: AttendanceRankHistorySummary | null = null;
    if (fx.checkinsCsv || fx.rankHistoryCsv) {
      const parsedCheckins = fx.checkinsCsv ? parseCheckinsCsv(fx.checkinsCsv) : { rows: [], rejected: [] };
      const parsedRanks = fx.rankHistoryCsv ? parseRankHistoryCsv(fx.rankHistoryCsv) : { rows: [], rejected: [] };
      attendanceRankHistory = await withTx(pool, client => importAttendanceAndRankHistory(client, {
        checkins: parsedCheckins.rows,
        rankHistory: parsedRanks.rows,
        checkinRejected: parsedCheckins.rejected,
        rankRejected: parsedRanks.rejected,
      }));
    }
    const crosswalkCsv = fx.paymentCrosswalkCsv;
    const paymentCrosswalk = crosswalkCsv
      ? await withTx(pool, client => importPaymentCrosswalk(client, crosswalkCsv))
      : null;
    // mig-archive: record the exports the earlier loaders do not write, including
    // former and inactive members. Record-only aside from message_suppressions
    // upserts for addresses that already opted out. It does not create a
    // membership, charge, delete, or cancel. Absent files leave the route as before.
    let gymdeskArchive = null;
    if (fx.paymentsHistoryCsv || fx.bookingsCsv || fx.leadsCsv || fx.notesCsv || fx.proShopCsv || fx.waiverDocumentsCsv || fx.optOutsCsv) {
      const payments = fx.paymentsHistoryCsv ? parsePaymentHistoryCsv(fx.paymentsHistoryCsv) : { rows: [], rejected: [] };
      const bookings = fx.bookingsCsv ? parseBookingsCsv(fx.bookingsCsv) : { rows: [], rejected: [] };
      const leads = fx.leadsCsv ? parseLeadsCsv(fx.leadsCsv) : { rows: [], rejected: [] };
      const notes = fx.notesCsv ? parseMemberNotesCsv(fx.notesCsv) : { rows: [], rejected: [] };
      const proShop = fx.proShopCsv ? parseProShopCsv(fx.proShopCsv) : { rows: [], rejected: [] };
      const waivers = fx.waiverDocumentsCsv ? parseWaiverDocumentsCsv(fx.waiverDocumentsCsv) : { rows: [], rejected: [] };
      const optOuts = fx.optOutsCsv ? parseOptOutsCsv(fx.optOutsCsv) : { rows: [], rejected: [] };
      gymdeskArchive = await withTx(pool, client => importGymdeskArchive(client, {
        members: parsed.members,
        payments: payments.rows,
        bookings: bookings.rows,
        leads: leads.rows,
        notes: notes.rows,
        proShop: proShop.rows,
        waivers: waivers.rows,
        optOuts: optOuts.rows,
        checkins: fx.checkinsCsv ? parseCheckinsCsv(fx.checkinsCsv).rows : [],
        ranks: fx.rankHistoryCsv ? parseRankHistoryCsv(fx.rankHistoryCsv).rows : [],
        parserRejected: [
          ...payments.rejected,
          ...bookings.rejected,
          ...leads.rejected,
          ...notes.rejected,
          ...proShop.rejected,
          ...waivers.rejected,
          ...optOuts.rejected,
        ],
      }));
    }
    return {
      status: 200,
      body: {
        ...summary,
        households,
        billingSchedules,
        accountBalances,
        cimLinks,
        attendanceRankHistory,
        paymentCrosswalk,
        ...(gymdeskArchive ? { gymdeskArchive } : {}),
      },
    };
  }

  // mig-validate: READ-ONLY reconciliation of the migrated CRM state against the
  // GymDesk export — proves member counts and dollar totals match before cutover
  // trusts the data. It only SELECTs the additive imported_* record tables and
  // re-parses the export; it never writes a table, never runs a loader, never
  // charges, and flips no gate. Finance/owner only, since it reports revenue
  // totals per school.
  if (method === 'GET' && parts[1] === 'migration' && parts[2] === 'validate') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    if (!input.loadStaging) throw new CrmError(403, 'import_local_only', 'Validation reconciles against the fixture export files from the job.');
    const fx = await input.loadStaging();
    const report = await runMigrationValidation(pool, {
      membersCsv: fx.membersCsv,
      billingSchedulesCsv: fx.billingSchedulesCsv,
      balancesCsv: fx.balancesCsv,
      checkinsCsv: fx.checkinsCsv,
      rankHistoryCsv: fx.rankHistoryCsv,
      paymentsHistoryCsv: fx.paymentsHistoryCsv,
      bookingsCsv: fx.bookingsCsv,
      leadsCsv: fx.leadsCsv,
      notesCsv: fx.notesCsv,
      proShopCsv: fx.proShopCsv,
      waiverDocumentsCsv: fx.waiverDocumentsCsv,
      optOutsCsv: fx.optOutsCsv,
      profiles: fx.profiles,
    });
    return { status: 200, body: report };
  }

  // Safe-to-cancel: READ-ONLY recommendation. It does not delete rows and it
  // does not cancel GymDesk. Finance/owner only.
  if (method === 'GET' && parts[1] === 'migration' && parts[2] === 'safe-to-cancel') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    const fx = input.loadStaging ? await input.loadStaging() : null;
    const manifest = parseArchiveManifest(fx?.archiveManifestJson);
    let migValidatePass = false;
    if (fx) {
      try {
        const validation = await runMigrationValidation(pool, {
          membersCsv: fx.membersCsv,
          billingSchedulesCsv: fx.billingSchedulesCsv,
          balancesCsv: fx.balancesCsv,
          checkinsCsv: fx.checkinsCsv,
          rankHistoryCsv: fx.rankHistoryCsv,
          paymentsHistoryCsv: fx.paymentsHistoryCsv,
          bookingsCsv: fx.bookingsCsv,
          leadsCsv: fx.leadsCsv,
          notesCsv: fx.notesCsv,
          proShopCsv: fx.proShopCsv,
          waiverDocumentsCsv: fx.waiverDocumentsCsv,
          optOutsCsv: fx.optOutsCsv,
          profiles: fx.profiles,
        });
        migValidatePass = validation.pass;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/does not exist|42P01/i.test(message)) throw err;
        migValidatePass = false;
      }
    }
    const reportInput = await readSafeToCancelInputs(pool, { migValidatePass, manifest });
    return { status: 200, body: buildSafeToCancelReport(reportInput) };
  }

  if (method === 'POST' && parts[1] === 'imports' && parts[2] === 'payment-crosswalk') {
    if (role === 'family' || role === 'coach') throw new CrmError(403, 'forbidden', 'Staff only.');
    const csv = String(body.csv || '');
    if (!csv.trim()) throw new CrmError(400, 'bad_csv', 'Send the payment crosswalk CSV.');
    const result = await withTx(pool, client => importPaymentCrosswalk(client, csv));
    return { status: 200, body: result };
  }

  if (method === 'POST' && parts[1] === 'billing' && parts[2] === 'shadow') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    if (!input.loadStaging) throw new CrmError(403, 'forbidden', 'Shadow compare uses the fixture payments file.');
    const fx = await input.loadStaging();
    const payments = parsePayments(fx.paymentsCsv);
    const rows = await pool.query(
      `select ms.id, ms.gymdesk_member_id, ms.family_id, ms.location_id, ms.status, ms.biller, ms.next_bill_on, ms.paid_through_on,
              ms.started_on, ms.anchor_on, ms.billing_cadence, ms.manual_payment,
              ms.autopay_method, ms.payment_method_on_file,
              ms.billing_starts_on_first_checkin, ms.first_checkin_at,
              ms.discount_bps, ms.prepaid, ms.rollover_enabled, ms.rollover_cancelled, ms.rollover_cadence,
              ms.rollover_amount_cents, ms.rollover_anchor_on, ms.rollover_anchor_day,
              p.amount_cents, p.name as plan_name, p.interval::text as interval, p.grandfathered,
              p.program::text as program, p.start_on_first_checkin,
              h.status as hold_status, h.start_on, h.end_on,
              exists (
                select 1 from payment_profiles pp
                where pp.payment_profile_id is not null
                  and (pp.link_status is null or pp.link_status = 'confirmed')
                  and (pp.method_type is null or pp.method_type = 'card')
                  and ${profileServesMembershipSql('pp', 'ms')}
              ) as has_card,
              exists (
                select 1 from payment_profiles pp
                where pp.payment_profile_id is not null
                  and (pp.link_status is null or pp.link_status = 'confirmed')
                  and pp.method_type = 'bank'
                  and ${profileServesMembershipSql('pp', 'ms')}
              ) as has_bank,
              exists (
                select 1 from payment_profiles pp
                where pp.payment_profile_id is not null
                  and pp.link_status = 'confirmed'
                  and ${profileServesMembershipSql('pp', 'ms')}
              ) as confirmed_link,
              exists (
                select 1 from payment_profiles pp
                where pp.family_id = ms.family_id
                  and pp.payment_profile_id is not null
                  and pp.link_status = 'confirmed'
                  and pp.location_id is distinct from (
                    select mr.merchant_location_id from merchant_routes mr where mr.location_id = ms.location_id
                  )
              ) as confirmed_other_merchant
       from memberships ms
       join plans p on p.id = ms.plan_id
       left join lateral (
         select status, start_on, end_on from holds
         where membership_id = ms.id and status in ('approved', 'active')
         order by start_on desc limit 1
       ) h on true
       where ms.biller = 'gymdesk' or ms.gymdesk_member_id is not null or ms.billing_cadence is not null`,
    );
    const creditRows = await pool.query(
      `select id, family_id, remaining_cents, expires_on, created_at
       from tuition_credits where voided = false and remaining_cents > 0`,
    );
    const creditsByFamily = new Map<string, ShadowMember['credits']>();
    for (const credit of creditRows.rows) {
      const list = creditsByFamily.get(credit.family_id) || [];
      list.push({
        id: credit.id,
        remainingCents: credit.remaining_cents,
        expiresOn: asDay(credit.expires_on),
        createdAt: new Date(credit.created_at).toISOString(),
      });
      creditsByFamily.set(credit.family_id, list);
    }
    const merchantLocationId = String(body.merchantLocationId || '');
    const scoped = rows.rows.filter(row => merchantAccountFor(String(row.location_id)).merchantLocationId === merchantLocationId);
    const staged = parseStagingImport(fx.membersCsv);
    const blankRows = blankMemberIdReport({ rejected: staged.rejected, members: staged.members }).rows
      .filter(row => !merchantLocationId || !row.locationId || row.locationId === merchantLocationId);
    const gated = billingRunGates(scoped.map(row => {
      const memberId = row.gymdesk_member_id == null ? '' : String(row.gymdesk_member_id);
      return {
        id: String(row.id),
        memberId,
        locationId: String(row.location_id),
        plan: row.plan_name == null ? '' : String(row.plan_name),
        amountCents: Number(row.amount_cents || 0),
        discountBps: Number(row.discount_bps || 0),
        cadence: membershipCadence({
          billingCadence: row.billing_cadence == null ? null : String(row.billing_cadence),
          plan: {
            name: row.plan_name == null ? '' : String(row.plan_name),
            program: row.program == null ? '' : String(row.program),
            grandfathered: row.grandfathered === true,
            interval: row.interval == null ? null : String(row.interval),
          },
        }),
        nextBillOn: asDay(row.next_bill_on),
        manualPayment: row.manual_payment === true,
        hasCard: row.has_card === true,
        hasBankProfile: row.has_bank === true,
        autopayMethod: row.autopay_method === 'card' || row.autopay_method === 'bank' ? row.autopay_method : null,
        paymentMethodOnFile: row.payment_method_on_file === true,
        imported: true,
        profileLink: row.confirmed_link === true
          ? 'confirmed'
          : row.confirmed_other_merchant === true
            ? 'cross_merchant'
            : 'missing',
        status: String(row.status || ''),
      };
    }), blankRows);
    const readyIds = new Set(gated.ready.map(row => row.id));
    const blockedMemberIds = new Set(
      gated.blocked.map(row => row.memberId).filter((id): id is string => !!id),
    );
    for (const row of gated.ready) {
      if (row.memberId) blockedMemberIds.delete(row.memberId);
    }
    const members: ShadowMember[] = scoped.filter(row => readyIds.has(String(row.id))).map(row => {
      const firstCheckin = row.billing_starts_on_first_checkin === true || row.start_on_first_checkin === true;
      const start = billingStart({
        startedOn: asDay(row.started_on) || '',
        anchorOn: asDay(row.anchor_on),
        enabled: firstCheckin,
        firstCheckinOn: asDay(row.first_checkin_at),
      });
      return {
        memberId: row.gymdesk_member_id,
        locationId: row.location_id,
        status: row.status,
        biller: row.biller,
        nextBillOn: start.waiting ? null : (firstCheckin ? start.anchor : asDay(row.next_bill_on)),
        paidThroughOn: asDay(row.paid_through_on),
        amountCents: row.amount_cents,
        discountBps: row.discount_bps,
        prepaid: row.prepaid,
        rolloverEnabled: row.rollover_enabled,
        rolloverCancelled: row.rollover_cancelled,
        rolloverCadence: row.rollover_cadence,
        rolloverAmountCents: row.rollover_amount_cents,
        rolloverAnchorOn: asDay(row.rollover_anchor_on),
        rolloverAnchorDay: row.rollover_anchor_day,
        credits: creditsByFamily.get(row.family_id) || [],
        hold: row.hold_status ? { status: row.hold_status, startOn: asDay(row.start_on) || '', endOn: asDay(row.end_on) || '' } : null,
      };
    });
    const openPayments = payments.filter(pay => !blockedMemberIds.has(pay.memberId));
    const report = compareShadowDay({
      on: body.on,
      merchantLocationId,
      members,
      payments: openPayments,
    });
    const blocked = gated.blocked.map(row => ({
      memberId: row.memberId,
      locationId: row.locationId,
      plan: row.plan,
      amountCents: row.amountCents,
      reasons: row.reasons,
      row: row.row ?? null,
    }));
    const summary = {
      ...report,
      blocked,
      blankMemberIds: gated.blankMemberIds,
      blankMemberIdRows: gated.blankMemberIdRows,
      submitted: false,
    };
    await pool.query(
      `insert into billing_shadow_runs (merchant_location_id, run_on, summary) values ($1, $2, $3::jsonb)
       on conflict (merchant_location_id, run_on) do update set summary = excluded.summary`,
      [merchantLocationId, body.on, JSON.stringify(summary)],
    );
    return { status: 200, body: summary };
  }

  if (method === 'POST' && parts[1] === 'billing' && parts[2] === 'dunning' && parts[3] === 'preview') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    const schedule = dunningSchedule(body.on || chicagoToday(now));
    return { status: 200, body: { sent: false, attempts: schedule } };
  }

  if (method === 'GET' && parts[1] === 'families' && parts[3] === 'statements') {
    if (role === 'family' && !actor.familyIds.includes(parts[2])) throw new CrmError(404, 'not_found', 'Not found.');
    const year = search.get('year') || '2026';
    const rows = await pool.query(
      `select to_char(occurred_on, 'YYYY-MM') as month,
              coalesce(sum(case
                when source_type in ('tuition_credit', 'referral_reward') and amount_cents > 0 then 0
                else amount_cents
              end), 0)::int as cents
       from ledger_entries where family_id = $1 and shadow = false and occurred_on >= $2 and occurred_on < $3
       group by 1 order by 1`,
      [parts[2], `${year}-01-01`, `${Number(year) + 1}-01-01`],
    );
    const total = rows.rows.reduce((sum, row) => sum + row.cents, 0);
    const balance = await creditBalance(pool, parts[2], chicagoToday(now));
    return { status: 200, body: { year: Number(year), months: rows.rows, totalCents: total, creditBalanceCents: balance, delivery: 'not_sent' } };
  }

  if (method === 'GET' && parts[1] === 'families' && parts[3] === 'timeline') {
    if (role === 'family' && !actor.familyIds.includes(parts[2])) throw new CrmError(404, 'not_found', 'Not found.');
    const events = await loadFamilyTimeline(pool, parts[2]);
    return { status: 200, body: { events: events.rows } };
  }

  if (method === 'GET' && parts[1] === 'members' && parts[3] === 'timeline') {
    const member = await pool.query(`select id, family_id, location_id from members where id = $1`, [parts[2]]);
    if (!member.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (role === 'family' && !actor.familyIds.includes(member.rows[0].family_id)) throw new CrmError(404, 'not_found', 'Not found.');
    if (role !== 'family' && role !== 'owner' && !actor.locationIds.includes(member.rows[0].location_id)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const events = await loadFamilyTimeline(pool, member.rows[0].family_id);
    const rows = events.rows.filter(row => !row.member_id || row.member_id === member.rows[0].id);
    return { status: 200, body: { events: rows } };
  }

  if (method === 'GET' && parts[1] === 'families' && parts[3] === 'switcher') {
    if (role === 'family' && !actor.familyIds.includes(parts[2])) throw new CrmError(404, 'not_found', 'Not found.');
    const rows = await pool.query(
      `select id, first_name, last_name, location_id from members where family_id = $1 order by first_name`,
      [parts[2]],
    );
    return { status: 200, body: { familyId: parts[2], members: rows.rows } };
  }

  if (method === 'POST' && parts[1] === 'automations' && parts[2] === 'run') {
    if (role !== 'owner') throw new CrmError(403, 'forbidden', 'Owner only.');
    const rules = await pool.query(`select code from automation_rules where dry_run = true and enabled = false`);
    for (const rule of rules.rows) {
      await pool.query(
        `insert into communication_log (rule_code, channel, status, template_code) values ($1, 'email', 'dry_run', $1)`,
        [rule.code],
      );
    }
    return { status: 200, body: { sent: false, logged: rules.rowCount } };
  }

  if (method === 'POST' && parts[1] === 'qbo' && parts[2] === 'preview') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    assertQboOffline(env);
    const company = companyForSchool(body.locationId || 'waunakee');
    const doc = instructorBill({
      companyId: company.id,
      txnDate: body.on || chicagoToday(now),
      vendorName: body.vendorName || 'Instructor Sample',
      amountCents: body.amountCents || 1000,
      expenseAccount: 'FIX-5000',
      payableAccount: 'FIX-2000',
      className: body.locationId || 'waunakee',
      description: 'Fixture private-lesson share',
    });
    await pool.query(
      `insert into qbo_export_previews (company_id, kind, period_start, period_end, payload, submitted)
       values ($1, 'bill', $2, $2, $3::jsonb, false)`,
      [company.id, body.on || chicagoToday(now), JSON.stringify(doc.payload)],
    );
    return { status: 200, body: doc };
  }

  if (method === 'POST' && parts[1] === 'payment-profiles' && parts[2] === 'accept') {
    if (role !== 'owner' && role !== 'family' && role !== 'front_desk' && role !== 'school_lead') {
      throw new CrmError(403, 'forbidden', 'Not allowed.');
    }
    // Default OFF: identical stub behavior — acknowledge the token, store nothing,
    // never touch the network or the database.
    if (env.BILLING_CHARGES_ENABLED !== '1') {
      return {
        status: 200,
        body: { stored: false, charged: false, mode: 'sandbox', reason: 'profile_create_disabled' },
      };
    }
    // Flag on + sandbox: vault the Accept.js token into a CIM profile and persist
    // the returned ids so the charge path (selectCimProfile / attemptCharge) can
    // later bill them. A raw card number is refused by the gate and never stored.
    const familyId = String(
      body.familyId || (role === 'family' && actor.familyIds.length === 1 ? actor.familyIds[0] : ''),
    );
    if (!familyId) throw new CrmError(400, 'family_required', 'A family is required to store a card.');
    if (role === 'family' && !actor.familyIds.includes(familyId)) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const familyLocations = await pool.query(
      `select distinct location_id from members where family_id = $1`,
      [familyId],
    );
    const schools = familyLocations.rows.map(r => String(r.location_id));
    let locationId = String(body.locationId || '');
    if (locationId) {
      if (!schools.includes(locationId)) {
        throw new CrmError(400, 'bad_location', 'That family does not attend that school.');
      }
    } else if (schools.length === 1) {
      locationId = schools[0];
    } else {
      throw new CrmError(400, 'bad_location', 'A school is required to store this card.');
    }
    if (role !== 'owner' && role !== 'family') staffSchool(actor, locationId);
    let merchantLocationId: string;
    try {
      merchantLocationId = merchantAccountFor(locationId).merchantLocationId;
    } catch {
      throw new CrmError(400, 'bad_location', 'No merchant account for that school.');
    }
    const methodType = body.methodType === 'bank' ? 'bank' : 'card';
    const result = await attemptCreateProfile(env, {
      opaqueData: body.opaqueData,
      customerProfileId: body.customerProfileId,
      merchantCustomerId: body.merchantCustomerId ? String(body.merchantCustomerId) : undefined,
      description: `LVLUP family ${familyId}`,
      email: typeof body.email === 'string' ? body.email : undefined,
    });
    let stored = false;
    if (result.customerPaymentProfileId) {
      await withTx(pool, client =>
        storeVaultedProfile(client, {
          merchantLocationId,
          familyId,
          customerProfileId: result.customerProfileId,
          paymentProfileId: result.customerPaymentProfileId!,
          methodType,
        }),
      );
      stored = true;
    }
    return {
      status: 200,
      body: {
        stored,
        charged: false,
        mode: 'sandbox',
        duplicate: result.duplicate,
        customerProfileId: result.customerProfileId,
        paymentProfileId: result.customerPaymentProfileId,
      },
    };
  }

  if (method === 'GET' && parts[1] === 'me' && parts[2] === 'payment-method') {
    // Read-only, masked view of the card/bank on file. Never charges, never
    // returns a full number. A family sees their own; owner/front-desk/school-lead
    // may read a named family they can reach. Not in the public allowlist.
    if (role !== 'owner' && role !== 'family' && role !== 'front_desk' && role !== 'school_lead') {
      throw new CrmError(403, 'forbidden', 'Not allowed.');
    }
    let familyId = String(search.get('familyId') || '');
    if (role === 'family') {
      if (familyId && !actor.familyIds.includes(familyId)) throw new CrmError(404, 'not_found', 'Not found.');
      if (!familyId) familyId = actor.familyIds.length === 1 ? actor.familyIds[0] : '';
      if (!familyId) throw new CrmError(400, 'family_required', 'A family is required.');
    } else {
      if (!familyId) throw new CrmError(400, 'family_required', 'A family is required.');
      // Staff must have access to a school this family attends.
      const familyLocations = await pool.query(
        `select distinct location_id from members where family_id = $1`,
        [familyId],
      );
      const schools = familyLocations.rows.map(r => String(r.location_id));
      if (role !== 'owner' && !schools.some(s => actor.locationIds.includes(s))) {
        throw new CrmError(404, 'not_found', 'Not found.');
      }
    }
    const rows = await pool.query(
      `select customer_profile_id, payment_profile_id, brand, method_type, exp_month, exp_year, is_default
         from payment_profiles
        where family_id = $1 and environment = 'sandbox'
        order by is_default desc, created_at desc`,
      [familyId],
    );
    const configured = profileReadConfigured(env);
    if (!rows.rowCount) {
      return { status: 200, body: { mode: 'sandbox', source: 'none', configured, methods: [] } };
    }
    const stored = rows.rows.map(maskStoredProfile);
    // Prefer a live, masked gateway read when the sandbox is configured; it is the
    // only source of the real last 4. Fall back to the stored columns on any
    // gateway error so the UI still shows brand + expiry without a live call.
    if (configured) {
      const customerProfileId = String(rows.rows[0].customer_profile_id || '');
      try {
        const view = await fetchCustomerProfile(env, { customerProfileId });
        return { status: 200, body: { ...view, configured: true, methods: view.paymentMethods } };
      } catch (err) {
        const code = err instanceof CrmError ? err.code : 'gateway_error';
        return {
          status: 200,
          body: { mode: 'sandbox', source: 'stored', configured: true, readError: code, customerProfileId, methods: stored },
        };
      }
    }
    return { status: 200, body: { mode: 'sandbox', source: 'stored', configured: false, methods: stored } };
  }

  if (method === 'GET' && parts[1] === 'reports' && parts[2] === 'retention') {
    if (role === 'family' || role === 'coach') throw new CrmError(403, 'forbidden', 'Staff only.');
    const locationId = search.get('locationId') || '';
    if (locationId) staffSchool(actor, locationId);
    const trials = await pool.query(
      `select count(*)::int as n from leads where ($1 = '' or location_id = $1) and pipeline_status in ('trial_booked', 'trial_attended', 'converted')`,
      [locationId],
    );
    const converted = await pool.query(
      `select count(*)::int as n from leads where ($1 = '' or location_id = $1) and pipeline_status = 'converted'`,
      [locationId],
    );
    return {
      status: 200,
      body: {
        trials: trials.rows[0].n,
        converted: converted.rows[0].n,
        conversionRate: trials.rows[0].n ? converted.rows[0].n / trials.rows[0].n : 0,
        atRiskRule: 'recent <= half of a baseline of at least 4 classes',
      },
    };
  }

  if (method === 'GET' && parts[1] === 'parties') {
    const locationId = search.get('locationId') || '';
    staffSchool(actor, locationId);
    const rows = await pool.query(
      `select b.id, b.host_name, b.host_email, b.child_name, b.payment_status, b.charged, b.status,
              p.name as package_name, s.starts_at
       from party_bookings b
       join party_packages p on p.id = b.package_id
       join party_slots s on s.id = b.slot_id
       where b.location_id = $1 and b.status = 'booked'
       order by s.starts_at`,
      [locationId],
    );
    return { status: 200, body: { parties: rows.rows } };
  }

  if (method === 'POST' && parts[1] === 'leads' && parts[3] === 'convert') {
    if (role !== 'owner' && role !== 'school_lead' && role !== 'front_desk') throw new CrmError(403, 'forbidden', 'Staff only.');
    const lead = await pool.query(`select * from leads where id = $1`, [parts[2]]);
    if (!lead.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const row = lead.rows[0];
    staffSchool(actor, row.location_id);
    const result = await withTx(pool, async client => convertLead(client, row, body, actor.email));
    return { status: 200, body: result };
  }

  if (method === 'GET' && parts[1] === 'reports' && parts[2] === 'at-risk') {
    if (role === 'family') throw new CrmError(403, 'forbidden', 'Staff only.');
    return { status: 200, body: { flagged: isAtRisk({ recent: Number(search.get('recent') || 0), baseline: Number(search.get('baseline') || 0) }) } };
  }

  if (method === 'POST' && parts[1] === 'holds' && parts[3] === 'decision') {
    if (!canApproveHolds(role)) throw new CrmError(403, 'forbidden', 'School lead approval required.');
    const hold = await pool.query(
      `select h.id, h.membership_id, h.start_on::text as start_on, h.end_on::text as end_on, ms.location_id
         from holds h join memberships ms on ms.id = h.membership_id where h.id = $1`,
      [parts[2]],
    );
    if (!hold.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    if (role !== 'owner' && !actor.locationIds.includes(hold.rows[0].location_id)) throw new CrmError(404, 'not_found', 'Not found.');
    const status = body.decision === 'denied' ? 'denied' : 'approved';
    if (status === 'approved') {
      const row = hold.rows[0];
      await assertHoldLimits(pool, {
        membershipId: String(row.membership_id),
        locationId: String(row.location_id),
        startOn: String(row.start_on),
        endOn: row.end_on ? String(row.end_on) : null,
        exceptHoldId: String(row.id),
      });
    }
    await pool.query(`update holds set status = $2 where id = $1`, [parts[2], status]);
    await pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, $2, 'hold', $3, $4)`,
      [actor.email, status, parts[2], hold.rows[0].location_id],
    );
    return { status: 200, body: { status } };
  }

  if (method === 'POST' && parts[1] === 'charges' && parts[2] === 'attempt') {
    if (role !== 'owner' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
    // Default off: attemptCharge's gate throws `charges_disabled` before any
    // network call, so this stays a no-op until the sandbox flag is flipped on.
    const result = await attemptCharge(env, body);
    return { status: 200, body: result };
  }

  const comms = await handleComms({ method, parts, search, actor, body, pool, env });
  if (comms) return comms;

  return null;
}

async function loadFamilyTimeline(pool: PoolLike, familyId: string) {
  return pool.query(
    `select 'attendance' as kind, a.attended_on as on, a.source as label, a.member_id::text as member_id
     from attendance a join members m on m.id = a.member_id where m.family_id = $1
     union all
     select 'attendance', (s.starts_at at time zone 'America/Chicago')::date, 'booked', b.member_id::text
     from bookings b
     join class_sessions s on s.id = b.session_id
     join members m on m.id = b.member_id
     where m.family_id = $1
       and b.status in ('booked', 'checked_in')
       and s.status = 'scheduled'
       and s.starts_at <= now()
       and coalesce(b.counts_toward_rank, true) = true
       and not exists (
         select 1 from attendance a
          where a.member_id = b.member_id
            and a.status in ('present', 'late')
            and (a.session_id = b.session_id or (a.session_id is null and a.attended_on = (s.starts_at at time zone 'America/Chicago')::date))
       )
     union all
     select 'rank', e.awarded_on, rk.name, e.member_id::text
     from member_rank_events e
     join members m on m.id = e.member_id join ranks rk on rk.id = e.rank_id where m.family_id = $1
     union all
     select 'ledger', l.occurred_on, l.source_type, l.member_id::text
     from ledger_entries l
     where l.family_id = $1 and l.shadow = false
     union all
     select 'lead', ld.created_at::date, ld.pipeline_status, null
     from leads ld
     join attributions at on at.lead_id = ld.id where at.family_id = $1
     union all
     select 'message', msg.created_at::date, left(msg.body, 140), t.member_id::text
     from messages msg
     join message_threads t on t.id = msg.thread_id
     where t.family_id = $1
     union all
     select 'automation', r.created_at::date, w.code, e.member_id::text
     from automation_step_runs r
     join automation_enrollments e on e.id = r.enrollment_id
     join automation_workflows w on w.id = e.workflow_id
     where e.family_id = $1
     union all
     select 'hold', f.start_on, left(coalesce(f.reason, 'Hold'), 140), mm.member_id::text
     from membership_freezes f
     join membership_members mm on mm.membership_id = f.membership_id
     join members m on m.id = mm.member_id
     where m.family_id = $1
       and f.status in ('active', 'ended')
     order by 2, 1`,
    [familyId],
  );
}

async function publicRoutes(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: unknown;
  pool: PoolLike;
  env?: PlatformEnv;
}): Promise<{ status: number; body: unknown }> {
  const { method, parts, search, pool } = input;
  const body = (input.body || {}) as Record<string, any>;
  if (method === 'GET' && parts[2] === 'goninja' && parts[3] === 'packages') {
    const locationId = search.get('locationId') || '';
    if (locationId !== 'goninjaW' && locationId !== 'goninjaV') throw new CrmError(404, 'not_found', 'Not found.');
    const packages = await pool.query(`select id, name, duration_min, price_cents, deposit_cents from party_packages where location_id = $1 and active`, [locationId]);
    const addons = await pool.query(`select id, name, price_cents from party_addons where location_id = $1 and active`, [locationId]);
    return { status: 200, body: { packages: packages.rows, addons: addons.rows } };
  }
  if (method === 'GET' && parts[2] === 'goninja' && parts[3] === 'slots') {
    const locationId = search.get('locationId') || '';
    const slots = await pool.query(
      `select s.id, s.starts_at, s.ends_at
       from party_slots s
       where s.location_id = $1 and s.status = 'open'
         and not exists (select 1 from party_bookings b where b.slot_id = s.id and b.status not in ('cancelled', 'canceled'))
       order by s.starts_at`,
      [locationId],
    );
    return { status: 200, body: { slots: slots.rows } };
  }
  if (method === 'POST' && parts[2] === 'goninja' && parts[3] === 'bookings' && !parts[4]) {
    const accessKey = randomUUID();
    try {
      const saved = await withTx(pool, async client => {
        const slot = await client.query(`select id, location_id from party_slots where id = $1 and status = 'open' for update`, [body.slotId]);
        if (!slot.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
        const taken = await client.query(`select 1 from party_bookings where slot_id = $1 and status not in ('cancelled', 'canceled')`, [body.slotId]);
        if (taken.rowCount) throw new CrmError(409, 'slot_taken', 'That party time is already booked.');
        const lead = await client.query(
          `insert into leads (location_id, guardian_name, email, child_name, child_age, source, status, pipeline_status, utm)
           values ($1, $2, $3, $4, $5, 'goninja_party', 'new', 'new', $6::jsonb) returning id`,
          [slot.rows[0].location_id, body.hostName, String(body.hostEmail || '').toLowerCase(), body.childName, String(body.childAge), JSON.stringify(body.utm || {})],
        );
        const booking = await client.query(
          `insert into party_bookings
             (slot_id, package_id, location_id, lead_id, host_name, host_email, child_name, child_age, guest_count, access_key_hash)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
          [body.slotId, body.packageId, slot.rows[0].location_id, lead.rows[0].id, body.hostName, String(body.hostEmail).toLowerCase(), body.childName, String(body.childAge), body.guestCount || 1, hashKey(accessKey)],
        );
        for (const addonId of body.addonIds || []) {
          await client.query(`insert into party_booking_addons (booking_id, addon_id) values ($1, $2)`, [booking.rows[0].id, addonId]);
        }
        await client.query(
          `insert into attributions (lead_id, location_id, source_type, source_id) values ($1, $2, 'party', $3)`,
          [lead.rows[0].id, slot.rows[0].location_id, booking.rows[0].id],
        );
        await client.query(
          `insert into parties (location_id, lead_id, party_on, package_name, headcount)
           select $1, $2, (s.starts_at at time zone 'America/Chicago')::date, p.name, $3
           from party_slots s, party_packages p where s.id = $4 and p.id = $5`,
          [slot.rows[0].location_id, lead.rows[0].id, body.guestCount || 1, body.slotId, body.packageId],
        );
        return booking.rows[0].id as string;
      });
      return { status: 201, body: { bookingId: saved, accessKey, charged: false, paymentStatus: 'unpaid' } };
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
        throw new CrmError(409, 'slot_taken', 'That party time is already booked.');
      }
      throw err;
    }
  }
  if (method === 'POST' && parts[2] === 'goninja' && parts[5] === 'payment') {
    const booking = await pool.query(`select access_key_hash, payment_status from party_bookings where id = $1`, [parts[4]]);
    if (!booking.rowCount || !keysMatch(booking.rows[0].access_key_hash, body.accessKey || '')) {
      throw new CrmError(404, 'not_found', 'Not found.');
    }
    const opaque = body.opaqueData?.dataValue || '';
    if (!body.opaqueData?.dataDescriptor || String(opaque).length < 8) {
      throw new CrmError(400, 'bad_token', 'An Accept.js token is required.');
    }
    const intent = body.pay === 'full' ? 'full_intent' : 'deposit_intent';
    await pool.query(`update party_bookings set payment_status = $2 where id = $1`, [parts[4], intent]);
    return { status: 200, body: { submitted: false, charged: false, paymentStatus: intent } };
  }
  if (method === 'GET' && parts[2] === 'trials') {
    const age = Number(search.get('age') || 0);
    const locationId = search.get('locationId') || '';
    const rows = await pool.query(
      `select id, title, starts_at, capacity, age_min, age_max from class_sessions
       where location_id = $1 and trial_open and status = 'scheduled'
         and (age_min is null or age_min <= $2) and (age_max is null or age_max >= $2)
         and starts_at > now()
       order by starts_at`,
      [locationId, age],
    );
    return { status: 200, body: { sessions: rows.rows } };
  }
  if (method === 'POST' && parts[2] === 'trials') {
    const age = Number(String(body.childAge).replace(/[^0-9].*$/, ''));
    const session = await pool.query(
      `select id, location_id, age_min, age_max, capacity from class_sessions where id = $1 and trial_open`,
      [body.sessionId],
    );
    if (!session.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const row = session.rows[0];
    if ((row.age_min != null && age < row.age_min) || (row.age_max != null && age > row.age_max)) {
      throw new CrmError(422, 'age', 'That class is for a different age group.');
    }
    const child = splitName(String(body.childName || ''));
    const guardian = splitName(String(body.guardianName || ''));
    const minor = !Number.isFinite(age) || age < 18;
    if (body.waiver && minor) {
      const signer = splitName(String(body.waiver.signerName || body.guardianName || ''));
      assertMinorGuardian({
        minor: true,
        required: true,
        guardianFirstName: signer.firstName,
        guardianLastName: signer.lastName,
        signature: body.waiver.signature || body.waiver.signatureData || '',
        signedByGuardianName: body.waiver.signerName || body.guardianName || '',
      });
    }
    const attribution = captureWebsiteAttribution(body);
    const saved = await withTx(pool, async client => {
      const lead = await client.query(
        `insert into leads
           (location_id, guardian_name, email, child_name, child_age, source, status, pipeline_status, utm,
            first_name, last_name, guardian_first_name, guardian_last_name)
         values ($1, $2, $3, $4, $5, $6, 'booked', 'trial_booked', $7::jsonb, $8, $9, $10, $11) returning id`,
        [
          row.location_id,
          body.guardianName,
          String(body.email || '').toLowerCase(),
          body.childName,
          String(body.childAge),
          body.source || 'website',
          JSON.stringify(attribution),
          child.firstName || null,
          child.lastName || null,
          guardian.firstName || null,
          guardian.lastName || null,
        ],
      );
      if (hasAdClick(attribution)) {
        await saveWebsiteAttribution(client, {
          leadId: String(lead.rows[0].id),
          locationId: String(row.location_id),
          attr: attribution,
        });
      }
      const booking = await client.query(
        `insert into bookings (session_id, kind, lead_id, status) values ($1, 'trial', $2, 'booked') returning id`,
        [row.id, lead.rows[0].id],
      );
      if (body.waiver?.version && body.waiver?.signerName) {
        const signer = splitName(String(body.waiver.signerName));
        await client.query(
          `insert into lead_waivers
             (lead_id, waiver_version, signer_name, signed_on, minor, first_name, last_name,
              guardian_first_name, guardian_last_name, signature_data, signed_by_guardian_name)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            lead.rows[0].id,
            body.waiver.version,
            body.waiver.signerName,
            body.waiver.signedOn || chicagoToday(),
            minor,
            child.firstName || null,
            child.lastName || null,
            signer.firstName || null,
            signer.lastName || null,
            body.waiver.signature || body.waiver.signatureData || null,
            body.waiver.signerName,
          ],
        );
      }
      await client.query(
        `insert into attributions (lead_id, location_id, source_type, source_id) values ($1, $2, 'trial', $3)`,
        [lead.rows[0].id, row.location_id, booking.rows[0].id],
      );
      let referral = null;
      const referralCode = referralCodeFrom(body, search);
      if (referralCode) {
        referral = await attributeReferral(client, {
          code: referralCode,
          leadId: lead.rows[0].id,
          locationId: row.location_id,
          stage: 'trial_booked',
          email: String(body.email || '').toLowerCase(),
        });
      }
      return { leadId: lead.rows[0].id, bookingId: booking.rows[0].id, referral };
    });
    if (adsConversionsEnabled(input.env)) {
      try {
        await queueAdStage(pool, { leadId: saved.leadId, locationId: String(row.location_id), stage: 'lead', actionSource: 'website', email: String(body.email || '').toLowerCase() });
        await queueAdStage(pool, { leadId: saved.leadId, locationId: String(row.location_id), stage: 'trial', actionSource: 'website', email: String(body.email || '').toLowerCase() });
      } catch (err) {
        if (err instanceof CrmError) throw err;
      }
    }
    return { status: 201, body: { leadId: saved.leadId, bookingId: saved.bookingId, referral: saved.referral, accountRequired: false } };
  }
  if (method === 'POST' && parts[2] === 'enroll') {
    const locationId = String(body.locationId || '');
    const place = await pool.query(`select id from locations where id = $1`, [locationId]);
    if (!place.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    const email = String(body.email || '').trim().toLowerCase();
    const guardianName = String(body.guardianName || '').trim();
    const childName = String(body.childName || '').trim();
    if (!guardianName || !childName) throw new CrmError(400, 'bad_lead', 'Guardian and child names are required.');
    if (!email.includes('@') || email.includes(' ')) throw new CrmError(400, 'bad_email', 'An email is required.');
    const attribution = captureWebsiteAttribution(body);
    const saved = await withTx(pool, async client => {
      const lead = await client.query(
        `insert into leads
           (location_id, guardian_name, email, child_name, child_age, source, status, pipeline_status, utm)
         values ($1, $2, $3, $4, $5, $6, 'new', 'new', $7::jsonb) returning id`,
        [
          locationId,
          guardianName,
          email,
          childName,
          body.childAge == null ? null : String(body.childAge),
          body.source || 'website',
          JSON.stringify(attribution),
        ],
      );
      if (hasAdClick(attribution)) {
        await saveWebsiteAttribution(client, { leadId: String(lead.rows[0].id), locationId, attr: attribution });
      }
      const referralCode = referralCodeFrom(body, search);
      let referral = null;
      if (referralCode) {
        referral = await attributeReferral(client, {
          code: referralCode,
          leadId: lead.rows[0].id,
          locationId,
          stage: 'lead',
          email,
        });
      }
      return { leadId: lead.rows[0].id as string, referral };
    });
    return { status: 201, body: { leadId: saved.leadId, referral: saved.referral, accountRequired: false, charged: false, sent: false } };
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}

async function convertLead(client: Db, lead: any, body: Record<string, any> = {}, actorEmail: string | null = null) {
  let guardian = await client.query(`select id from guardians where email = $1`, [lead.email]);
  if (!guardian.rowCount) {
    guardian = await client.query(
      `insert into guardians (email, first_name, last_name) values ($1, $2, $3) returning id`,
      [lead.email, lead.guardian_name, lead.guardian_name],
    );
  }
  const family = await client.query(`insert into families (display_name) values ($1) returning id`, [lead.child_name]);
  await client.query(
    `insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer') on conflict do nothing`,
    [family.rows[0].id, guardian.rows[0].id],
  );
  const member = await client.query(
    `insert into members (family_id, location_id, first_name, last_name, status, prospect_age)
     values ($1, $2, $3, $4, 'trial', $5) returning id`,
    [family.rows[0].id, lead.location_id, lead.child_name, lead.guardian_name, lead.child_age],
  );
  let plan = await client.query(`select id from plans where location_id = $1 and name = 'Trial' limit 1`, [lead.location_id]);
  if (!plan.rowCount) {
    plan = await client.query(
      `insert into plans (location_id, name, program, amount_cents, interval) values ($1, 'Trial', 'taekwondo', 0, 'prepaid_term') returning id`,
      [lead.location_id],
    );
  }
  const today = chicagoToday();
  const membership = await client.query(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on)
     values ($1, $2, $3, 'trial', 'gymdesk', $4, $4) returning id`,
    [family.rows[0].id, lead.location_id, plan.rows[0].id, today],
  );
  await client.query(
    `insert into membership_members (membership_id, member_id) values ($1, $2)`,
    [membership.rows[0].id, member.rows[0].id],
  );
  const waivers = await client.query(`select * from lead_waivers where lead_id = $1`, [lead.id]);
  for (const waiver of waivers.rows) {
    await client.query(
      `insert into waivers (family_id, member_id, location_id, waiver_version, signed_on, minor)
       values ($1, $2, $3, $4, $5, true)`,
      [family.rows[0].id, member.rows[0].id, lead.location_id, waiver.waiver_version, waiver.signed_on],
    );
    await client.query(
      `insert into member_documents (family_id, member_id, kind, title, signed_on, minor)
       values ($1, $2, 'waiver', $3, $4, true)`,
      [family.rows[0].id, member.rows[0].id, waiver.waiver_version, waiver.signed_on],
    );
  }
  await client.query(
    `update attributions set family_id = $2, member_id = $3 where lead_id = $1`,
    [lead.id, family.rows[0].id, member.rows[0].id],
  );
  await client.query(`update leads set pipeline_status = 'converted', status = 'enrolled' where id = $1`, [lead.id]);
  await client.query(
    `insert into ledger_entries (occurred_on, family_id, member_id, location_id, source_type, source_id, amount_cents, memo)
     values ($1, $2, $3, $4, 'membership', $5, 0, 'trial conversion')`,
    [today, family.rows[0].id, member.rows[0].id, lead.location_id, membership.rows[0].id],
  );
  const referralCode = referralCodeFrom(body);
  if (referralCode) {
    await attributeReferral(client, {
      code: referralCode,
      leadId: lead.id,
      locationId: lead.location_id,
      stage: 'lead',
      email: String(lead.email || '').toLowerCase(),
      actorEmail,
    });
  }
  const referral = await advanceReferral(client, {
    leadId: lead.id,
    familyId: family.rows[0].id,
    memberId: member.rows[0].id,
    locationId: lead.location_id,
    guardianName: lead.guardian_name || '',
    actorEmail,
  });
  return { familyId: family.rows[0].id, memberId: member.rows[0].id, leadId: lead.id, referral };
}

async function checkInFamily(pool: PoolLike, input: {
  familyId: string;
  locationId: string;
  source: string;
  latitude?: number;
  longitude?: number;
  now: Date;
  requireGeofence: boolean;
  sessionId?: string | null;
}) {
  const family = await pool.query(`select geofence_checkin_opt_in from families where id = $1`, [input.familyId]);
  if (!family.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const school = await pool.query(
    `select latitude, longitude, geofence_radius_m, checkin_minutes_before, checkin_minutes_after from locations where id = $1`,
    [input.locationId],
  );
  if (!school.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  if (input.requireGeofence) {
    if (!family.rows[0].geofence_checkin_opt_in) throw new CrmError(403, 'geofence_opt_out', 'Geofence check-in is off for this family.');
    const loc = school.rows[0];
    if (loc.latitude == null || loc.longitude == null || loc.geofence_radius_m == null) {
      throw new CrmError(409, 'geofence_not_configured', 'This school has no geofence yet.');
    }
    const fence = insideGeofence({
      latitude: Number(input.latitude),
      longitude: Number(input.longitude),
      schoolLatitude: Number(loc.latitude),
      schoolLongitude: Number(loc.longitude),
      radiusM: loc.geofence_radius_m,
    });
    if (!fence.inside) throw new CrmError(422, 'outside_geofence', 'Outside the school geofence.');
  }
  const window = school.rows[0];
  const preset = input.sessionId || await activeKioskSession(pool, input.locationId, input.now);
  const bookings = await pool.query(
    `select b.id as booking_id, b.member_id, m.geofence_checkin_opt_in, s.id as session_id, s.starts_at
     from bookings b
     join members m on m.id = b.member_id
     join class_sessions s on s.id = b.session_id
     where m.family_id = $1 and s.location_id = $2 and b.status = 'booked' and b.kind = 'member' and s.status = 'scheduled'
       and ($3::uuid is null or s.id = $3::uuid)`,
    [input.familyId, input.locationId, preset],
  );
  const checkedIn = [];
  const skipped: Array<{ memberId: string | null; reason: string; alert: boolean }> = [];
  if (preset && !bookings.rowCount) {
    skipped.push({ memberId: null, reason: 'not_booked', alert: true });
  }
  for (const booking of bookings.rows) {
    const starts = new Date(booking.starts_at).getTime();
    const open = sessionInCheckinWindow({
      nowMs: input.now.getTime(),
      startsAtMs: starts,
      beforeMin: window.checkin_minutes_before,
      afterMin: window.checkin_minutes_after,
    });
    if (!await familyHasLocationAccess(pool, booking.member_id, input.locationId)) {
      skipped.push({ memberId: booking.member_id, reason: 'no_location_access', alert: true });
      continue;
    }
    if (!open) { skipped.push({ memberId: booking.member_id, reason: 'outside_window', alert: true }); continue; }
    if (input.requireGeofence && !booking.geofence_checkin_opt_in) {
      skipped.push({ memberId: booking.member_id, reason: 'opted_out', alert: true });
      continue;
    }
    const existing = await pool.query(
      `select id from attendance where member_id = $1 and session_id = $2`,
      [booking.member_id, booking.session_id],
    );
    if (existing.rowCount) { skipped.push({ memberId: booking.member_id, reason: 'duplicate', alert: true }); continue; }
    const attendedOn = chicagoToday(input.now);
    await pool.query(
      `insert into attendance (session_id, member_id, location_id, attended_on, status, source)
       values ($1, $2, $3, $4, 'present', $5)`,
      [booking.session_id, booking.member_id, input.locationId, attendedOn, input.source],
    );
    await noteFirstCheckin(pool, booking.member_id, attendedOn);
    checkedIn.push({ memberId: booking.member_id, sessionId: booking.session_id, source: input.source });
  }
  return {
    checkedIn,
    skipped,
    failed: skipped.filter(row => row.alert),
    alert: skipped.some(row => row.alert) && checkedIn.length === 0,
    sessionId: preset,
    coordinateStored: false,
  };
}

export async function shadowMembersFromRows(rows: any[]): Promise<ShadowMember[]> {
  return rows;
}

export { companyForSchool, merchantAccountFor, payoutReport };
export type { PayRule, TaughtLesson };
