/**
 * One household per family. The desk form, a lead, and an approved website request all come
 * through here: find the parent, find or add the student, add the membership, start billing,
 * in one transaction. Nothing here charges a card or sends a message.
 *
 *   POST /v1/enroll/household                 enroll one or more students
 *   POST /v1/enroll/quote                     what the picked memberships will bill, when, and the same-day intro credit
 *   POST /v1/enroll/intro-credit              turn the same-day intro credit on or off for a school
 *   GET  /v1/enroll/memberships?locationId=   the Memberships page
 *   GET  /v1/enroll/requests?locationId=      website requests waiting for staff
 *   POST /v1/enroll/requests/:id/decline      close a request without enrolling
 *   GET  /v1/enroll/lead/:id                  fill the form from a lead
 *   POST /v1/enroll/new-lead                  add a walk-in or a caller, with or without a trial date
 */
import { assertThreeXAge } from './three-x-age.ts';
import { adsConversionsEnabled, queueAdStage, type AdsEnv } from './ads-leads.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { feeCentsFor, merchantAccountId, planBillingRun } from './billing-plan.ts';
import { findCardPayload } from './card-guard.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { startBilling } from './enroll-billing.ts';
import { CrmError, priceMoved } from './errors.ts';
import { familyLeads, lockFamily, sameChild } from './first-class.ts';
import { afterLeadEnrolled } from './first-class-followups.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { linkReferral } from './family-referrals.ts';
import { senderPicked } from './family-referral-routes.ts';
import { afterIntro, decideIntro, familyEmails, giveIntroCredit, introCredit, placeIntro, saveIntroSetting, startOnAt, WAITING_REQUEST, type IntroAsk } from './intro-credit.ts';
import type { MembersPipelineEnv } from './members-pipeline.ts';
import { assertNoPhoneText, joinName, splitName } from './names.ts';
import { ageOn, keepBirthDate, readBirthDate } from './lead-birth.ts';
import { normalizeDeliveryAddress } from './parked-access.ts';
import { billAfter, payWords, planToSell } from './plan-offers.ts';
import { loadMerchantFee } from './pos-method.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid, isUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { membershipsView } from './school-settings.ts';
import { canDiscount, canEnroll, platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';
import { creditFits, loadLots, useLots, usedCents } from './tuition-credits.ts';

export type Guardian = { first: string; last: string; email: string; phone: string };
export type Student = { first: string; last: string; birthDate: string | null };

type DispatchResult = { status: number; body: unknown };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const text = (value: unknown, max = 80) => String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

export function nameParts(full: unknown): { first: string; last: string } {
  const name = splitName(text(full, 160));
  return { first: name.firstName, last: name.lastName };
}

/**
 * Find this parent's family, or start one. The email decides. A phone number counts only with a
 * matching name, because phones get shared and recycled. Details already on file are kept.
 */
export async function matchHousehold(client: Sql, guardian: Guardian, familyName: string): Promise<{ familyId: string; existing: boolean }> {
  const { email, phone, digits } = contactOf(guardian);
  // Two people enrolling the same family at once wait here, so the second finds the first's family.
  await client.query(`select pg_advisory_xact_lock(hashtext($1))`, ['household:' + (email || digits)]);
  const match = await findHousehold(client, guardian);
  let guardianId = match ? String(match.id) : '';
  if (match?.by_email) {
    await client.query(
      `update guardians
          set phone = coalesce(nullif(btrim(phone), ''), nullif($2, '')),
              first_name = coalesce(nullif(btrim(first_name), ''), nullif($3, '')),
              last_name = coalesce(nullif(btrim(last_name), ''), nullif($4, ''))
        where id = $1`,
      [guardianId, phone, guardian.first, guardian.last],
    );
  }
  if (match?.family_id) return { familyId: String(match.family_id), existing: true };
  if (!guardianId && email) {
    guardianId = String((await client.query(
      `insert into guardians (email, first_name, last_name, phone) values ($1, $2, $3, $4) returning id`,
      [email, guardian.first || null, guardian.last || null, phone || null],
    )).rows[0].id);
  }
  const familyId = String((await client.query(
    `insert into families (display_name) values ($1) returning id`,
    [joinName(guardian.first, guardian.last) || familyName],
  )).rows[0].id);
  if (guardianId) {
    await client.query(
      `insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer') on conflict do nothing`,
      [familyId, guardianId],
    );
  }
  return { familyId, existing: false };
}

function contactOf(guardian: Guardian): { email: string; phone: string; digits: string } {
  const phone = normalizeDeliveryAddress(guardian.phone);
  return { email: guardian.email.trim().toLowerCase(), phone, digits: phone.replace(/\D/g, '').slice(-10) };
}

/** The parent this would match, and their family. Reads only. */
async function findHousehold(db: Sql, guardian: Guardian): Promise<Record<string, any> | undefined> {
  const { email, digits } = contactOf(guardian);
  const found = await db.query(
    `select g.id, lower(g.email) = $1 as by_email, gf.family_id
       from guardians g
       left join guardian_families gf on gf.guardian_id = g.id
      where ($1 <> '' and $1 in (lower(g.email), lower(g.email_2), lower(g.secondary_email)))
         or ($2 <> '' and right(regexp_replace(g.phone, '\\D', '', 'g'), 10) = $2
             and (lower(g.last_name) = lower($4) or lower(g.first_name) = lower($3)))
      order by (lower(g.email) = $1) desc,
               (select count(*) from members m where m.family_id = gf.family_id and m.status = 'active') desc,
               gf.family_id nulls last
      limit 1`,
    [email, digits, guardian.first, guardian.last],
  );
  return found.rows[0];
}

/**
 * Find this student in the family, or add them. A student who left comes back on the same record.
 * `enrolledAt` is the school when they already have a membership with this brand.
 */
export async function saveStudent(client: Sql, familyId: string, locationId: string, student: Student): Promise<{ memberId: string; enrolledAt: string; enrolledSchool?: string }> {
  // One enrollment of a family at a time, whichever page it comes from, or one child could get two memberships. Held until the transaction ends.
  await client.query(`select pg_advisory_xact_lock(hashtext($1))`, ['students:' + familyId]);
  const row = await findStudent(client, familyId, locationId, student);
  if (row?.enrolled) return { memberId: String(row.id), enrolledAt: String(row.school), enrolledSchool: String(row.location_id) };
  if (row) {
    await client.query(
      `update members
          set location_id = $2, status = 'active', birth_date = coalesce(birth_date, $3::date),
              cancel_reason = null, canceled_on = null, hold_reason = null, hold_resume_on = null, status_changed_at = now()
        where id = $1`,
      [row.id, locationId, student.birthDate],
    );
    return { memberId: String(row.id), enrolledAt: '' };
  }
  const added = await client.query(
    `insert into members (family_id, location_id, first_name, last_name, birth_date, status, status_changed_at)
     values ($1, $2, $3, $4, $5, 'active', now()) returning id`,
    [familyId, locationId, student.first, student.last || student.first, student.birthDate],
  );
  return { memberId: String(added.rows[0].id), enrolledAt: '' };
}

/** The record saveStudent would use. Reads only. */
async function findStudent(db: Sql, familyId: string, locationId: string, student: Student): Promise<Record<string, any> | undefined> {
  const found = await db.query(
    `select m.id, l.name as school, m.location_id,
            exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
                     where mm.member_id = m.id and ms.status in ('active', 'hold', 'pending_cancel', 'past_due')) as enrolled
       from members m
       join locations l on l.id = m.location_id
       join locations here on here.id = $2 and here.brand = l.brand
      where m.family_id = $1 and lower(m.first_name) = lower($3)
        and (m.birth_date is null or $4::date is null or m.birth_date = $4::date)
      order by enrolled desc, (m.location_id = $2) desc, m.created_at
      limit 1`,
    [familyId, locationId, student.first, student.birthDate],
  );
  return found.rows[0];
}

/** The waiver a parent signed as a lead goes with the student, so nobody has to sign it again. */
export async function copyLeadWaivers(client: Sql, leadId: string, familyId: string, memberId: string, locationId: string): Promise<void> {
  const signed = await client.query(`select waiver_version, signed_on from lead_waivers where lead_id = $1`, [leadId]);
  for (const waiver of signed.rows) {
    await client.query(
      `insert into waivers (family_id, member_id, location_id, waiver_version, signed_on, minor) values ($1, $2, $3, $4, $5, true)`,
      [familyId, memberId, locationId, waiver.waiver_version, waiver.signed_on],
    );
    await client.query(
      `insert into member_documents (family_id, member_id, kind, title, signed_on, minor) values ($1, $2, 'waiver', $3, $4, true)`,
      [familyId, memberId, waiver.waiver_version, waiver.signed_on],
    );
  }
}

function assertEnroller(actor: Actor | null, locationId: string): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'The front desk or a school lead enrolls students.');
  if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  return actor;
}

function cleanGuardian(raw: unknown): Guardian {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const guardian = { first: text(g.firstName), last: text(g.lastName), email: text(g.email, 200).toLowerCase(), phone: '' };
  if (!guardian.first || !guardian.last) throw new CrmError(400, 'bad_guardian', 'Enter the parent’s first and last name.');
  assertNoPhoneText(joinName(guardian.first, guardian.last));
  if (!EMAIL_RE.test(guardian.email)) throw new CrmError(400, 'bad_email', 'Enter the parent’s email.');
  if (text(g.phone)) {
    guardian.phone = normalizeDeliveryAddress(g.phone);
    if (!guardian.phone || guardian.phone.includes('@')) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
  }
  return guardian;
}

function realDay(value: string): boolean {
  return DATE_RE.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value + 'T12:00:00Z').toISOString().slice(0, 10) === value;
}

/** What the form says about the intro class: null for no answer, 'no', or the day. */
const introAnswer = (value: unknown): string | null => text(value, 10) || null;

type FormStudent = Student & { planId: string; quotedCents: number | null; introOn: string | null; quotedCreditCents: number | null };

function cleanStudent(raw: unknown, today: string): FormStudent {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const student = { first: text(s.firstName), last: text(s.lastName), birthDate: text(s.birthDate), planId: text(s.planId), quotedCents: s.quotedCents == null ? null : Number(s.quotedCents),
    introOn: introAnswer(s.introOn), quotedCreditCents: s.quotedCreditCents == null ? null : Number(s.quotedCreditCents) };
  if (!student.first || !student.last) throw new CrmError(400, 'bad_student', 'Enter the student’s first and last name.');
  assertNoPhoneText(joinName(student.first, student.last));
  if (!realDay(student.birthDate) || student.birthDate >= today || student.birthDate < '1900-01-01') {
    throw new CrmError(400, 'bad_birth_date', `Enter ${student.first}’s birthday.`);
  }
  if (!student.planId) throw new CrmError(400, 'bad_plan', `Pick a membership for ${student.first}.`);
  assertUuid(student.planId);
  return student;
}

/** The date and discount the desk typed. The quote and the enrollment read them the same way. */
function cleanTerms(body: Record<string, unknown>, who: Actor, today: string): { firstPaymentOn: string; discount: number } {
  const firstPaymentOn = text(body.firstPaymentOn) || today;
  const latest = new Date(Date.parse(today) + 90 * 86400000).toISOString().slice(0, 10);
  if (!realDay(firstPaymentOn) || firstPaymentOn < today || firstPaymentOn > latest) {
    throw new CrmError(400, 'bad_first_payment', 'Pick a first payment date from today to 90 days out.');
  }
  const discount = body.discountPercent == null || body.discountPercent === '' ? 0 : Number(body.discountPercent);
  if (!Number.isInteger(discount) || discount < 0 || discount > 100) throw new CrmError(400, 'bad_discount', 'Enter a discount from 0 to 100 percent.');
  if (discount && !canDiscount(platformRoleOf(who))) throw new CrmError(403, 'forbidden', 'Ask a school lead to give a discount.');
  return { firstPaymentOn, discount };
}

const lessDiscount = (cents: number, discount: number) => Math.round(cents * (100 - discount) / 100);

/** The first name on a request. Its days count for that student, and for the only student on the form when staff fixed the name. */
async function requestChild(db: Sql, requestId: string | null): Promise<string> {
  const row = requestId ? (await db.query(`select children->0->>'firstName' as first from enrollment_requests where id = $1`, [requestId])).rows[0] : null;
  return String(row?.first || '').trim().toLowerCase();
}

/** The referral code the family's own form came with. */
async function requestCode(client: Sql, requestId: string | null): Promise<string | null> {
  if (!requestId) return null;
  const row = (await client.query(`select children->0->>'referral' as code from enrollment_requests where id = $1`, [requestId])).rows[0];
  return row?.code ? String(row.code) : null;
}

type QuoteStudent = { first: string; last: string; birthDate: string | null; planId: string; introOn: string | null };

/** Fill in what is on the form so far. Nothing here has to be finished. */
function quoteStudents(body: Record<string, unknown>): QuoteStudent[] | null {
  if (!Array.isArray(body.students)) return null;
  return body.students.map(raw => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const birthDate = text(s.birthDate, 10);
    return { first: text(s.firstName), last: text(s.lastName), birthDate: realDay(birthDate) ? birthDate : null, planId: text(s.planId), introOn: introAnswer(s.introOn) };
  });
}

/** What the memberships on the form will bill, and when. Reads only. */
async function quoteEnrollment(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>): Promise<DispatchResult> {
  const locationId = text(body.locationId);
  const who = assertEnroller(actor, locationId);
  const { firstPaymentOn, discount } = cleanTerms(body, who, chicagoToday());
  const students = quoteStudents(body);
  const planIds = students ? students.map(row => row.planId) : Array.isArray(body.planIds) ? body.planIds.map(id => text(id)) : [];
  if (!planIds.length || planIds.length > 8) throw new CrmError(400, 'bad_plan', 'Pick a membership.');
  const fee = await loadMerchantFee(pool, merchantAccountId(locationId, null));
  const lines: QuoteLine[] = [];
  for (const planId of planIds) {
    const plan = await planToSell(pool, who, planId, locationId);
    // A quote saves nothing, so a birthday that is not typed yet is not asked for here. The enrollment needs it.
    const asked = students ? students[lines.length] : null;
    if (asked) await assertThreeXAge(pool, { planId: plan.id, students: [{ name: asked.first, birthDate: asked.birthDate }], audience: 'staff', noBirth: 'allow' });
    const amountCents = lessDiscount(plan.amount_cents, discount);
    lines.push({
      planId: plan.id, planName: plan.name, amountCents, pays: payWords(plan.interval), nextPaymentOn: billAfter(firstPaymentOn, plan.interval), program: plan.program,
      cardCents: amountCents + feeCentsFor(amountCents, 'card', fee), bankCents: amountCents + feeCentsFor(amountCents, 'bank', fee),
    });
  }
  const dueCents = students ? await quoteIntro(pool, { body, locationId, firstPaymentOn, students, lines, fee }) : null;
  const sum = (key: 'amountCents' | 'cardCents' | 'bankCents') => lines.reduce((total, line) => total + line[key], 0);
  return {
    status: 200,
    body: { firstPaymentOn, lines: lines.map(({ program: _program, ...line }) => line), amountCents: sum('amountCents'), cardCents: sum('cardCents'), bankCents: sum('bankCents'), ...(dueCents === null ? {} : { dueCents }), charged: false },
  };
}

type QuoteLine = { amountCents: number; cardCents: number; bankCents: number; program: string | null } & Record<string, unknown>;

/** Add the same-day intro credit, and other credit on the account, to each line. Null, and nothing added, when the offer applies to nobody on the form. */
async function quoteIntro(pool: SqlPool, input: {
  body: Record<string, unknown>; locationId: string; firstPaymentOn: string; students: QuoteStudent[]; lines: QuoteLine[]; fee: Awaited<ReturnType<typeof loadMerchantFee>>;
}): Promise<number | null> {
  const { body, locationId, firstPaymentOn, students, lines, fee } = input;
  const db = pool as unknown as Queryable;
  const g = (body.guardian && typeof body.guardian === 'object' ? body.guardian : {}) as Record<string, unknown>;
  const guardian = { first: text(g.firstName), last: text(g.lastName), email: text(g.email, 200).toLowerCase(), phone: text(g.phone, 40) };
  const id = (value: unknown) => (isUuid(String(value || '')) ? String(value) : null);
  const requestId = id(body.requestId);
  const [family, asked] = [guardian.email || guardian.phone ? await findHousehold(pool, guardian) : undefined, await requestChild(pool, requestId)];
  const familyId = family?.family_id ? String(family.family_id) : null;
  const now = new Date();
  const startOn = await startOnAt(db, locationId, firstPaymentOn);
  const rows = [];
  for (const [index, student] of students.entries()) {
    const line = lines[index];
    const member = familyId && student.first ? await findStudent(pool, familyId, locationId, student) : undefined;
    const intro = await introCredit(db, {
      locationId, planName: String(line.planName), amountCents: line.amountCents, memberId: member ? String(member.id) : null, familyId, guardianEmail: guardian.email, child: student,
      program: String(line.program || ''), leadId: id(body.leadId), requestId: students.length === 1 || student.first.toLowerCase() === asked ? requestId : null, answer: student.introOn, who: 'staff', now,
      onlyStudent: students.length === 1,
    });
    const place = placeIntro({ startOn, firstPaymentOn, hasSchedule: line.amountCents > 0 });
    rows.push({ line, intro, place, memberId: member ? String(member.id) : '' });
  }
  if (rows.every(row => row.intro.code === 'off' || row.intro.code === 'free')) return null;
  const other = await otherCredit(pool, { familyId, locationId, on: firstPaymentOn, bills: rows.map(row => ({
    memberId: row.memberId, cents: row.place.now ? afterIntro(row.line.amountCents, row.intro.creditCents, row.place).dueCents : 0,
  })) });
  return rows.reduce((total, { line, intro, place }, index) => {
    const { dueCents, carryCents } = afterIntro(line.amountCents, intro.creditCents, place);
    const due = dueCents - other[index];
    Object.assign(line, {
      ...(intro.code === 'off' || intro.code === 'free' ? {} : { intro: { code: intro.code, words: intro.words, hint: intro.hint, question: intro.question, days: intro.days, creditCents: intro.creditCents, ...place } }),
      otherCreditCents: other[index], dueCents: due, carryCents, cardCents: due + feeCentsFor(due, 'card', fee), bankCents: due + feeCentsFor(due, 'bank', fee),
    });
    return total + due;
  }, 0);
}

/** Credit already on the account that these first payments would use, after the family's own bills due by then. */
async function otherCredit(pool: SqlPool, input: { familyId: string | null; locationId: string; on: string; bills: Array<{ memberId: string; cents: number }> }): Promise<number[]> {
  const none = input.bills.map(() => 0);
  const db = pool as unknown as Queryable;
  if (!input.familyId || !input.bills.some(bill => bill.cents > 0)) return none;
  const today = chicagoToday();
  const lots = await loadLots(db, { on: today, families: [input.familyId], members: input.bills.map(bill => bill.memberId).filter(Boolean), schedules: [] });
  if (!lots.length) return none;
  const theirs = (await pool.query(
    `select s.id::text as id, s.location_id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where ms.family_id = $1 and s.schedule_status = 'active'`, [input.familyId],
  )).rows;
  if (theirs.length) {
    const plan = await planBillingRun(db, { on: input.on, since: today, locationIds: [...new Set(theirs.map(row => String(row.location_id)))], scheduleIds: theirs.map(row => String(row.id)) });
    for (const use of plan.lines.flatMap(line => line.creditUses)) {
      const lot = lots.find(row => row.id === use.creditId);
      if (lot) lot.left -= use.cents;
    }
  }
  return input.bills.map(bill => usedCents(useLots(lots.filter(lot => lot.left > 0), {
    scheduleId: '', dueOn: input.on, familyId: input.familyId, memberIds: bill.memberId ? [bill.memberId] : [], locationId: input.locationId, graceDays: 0,
  }, bill.cents, input.on)));
}

/** The first payment of each new membership as the billing run will ask for it, before a card fee. Reads only. */
async function firstPayments(pool: SqlPool, input: { familyId: string; locationId: string; on: string }): Promise<Map<string, { dueCents: number; creditCents: number }>> {
  const theirs = (await pool.query(
    `select s.id::text as id, s.location_id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where ms.family_id = $1 and s.schedule_status = 'active'`, [input.familyId],
  )).rows;
  if (!theirs.length) return new Map();
  const plan = await planBillingRun(pool as unknown as Queryable, { on: input.on, since: chicagoToday(), locationIds: [...new Set(theirs.map(row => String(row.location_id)))], scheduleIds: theirs.map(row => String(row.id)) });
  return new Map(plan.lines.filter(line => line.membershipId && line.kind === 'due' && line.dueOn === input.on && line.locationId === input.locationId)
    .map(line => [line.membershipId!, { dueCents: line.tuitionCents, creditCents: line.creditCents }]));
}

/** Tuition credit already on file for these students, without the intro credit just given. It lowers their payments below the price just quoted. */
async function unusedCredit(db: SqlPool, who: { familyId: string; memberIds: string[]; locationId: string; on: string }): Promise<number> {
  const lots = await loadLots(db as never, { on: who.on, families: [who.familyId], members: who.memberIds, schedules: [] });
  const bill = { scheduleId: '', dueOn: who.on, familyId: who.familyId, memberIds: who.memberIds, locationId: who.locationId, graceDays: 0 };
  const intro = new Set((await db.query(`select credit_id::text as id from intro_credits where credit_id = any($1::uuid[])`, [lots.map(lot => lot.id)])).rows.map(row => String(row.id)));
  return lots.filter(lot => !lot.scheduleId && !intro.has(lot.id) && creditFits(lot, bill)).reduce((sum, lot) => sum + lot.left, 0);
}

/**
 * The leads this form finishes, locked, and which student each one is. The one it was opened from
 * goes to the student with its name, or else to the first student. At the LVLUP schools every other
 * open lead of the same child goes too, by the email or phone on the form or on that lead: a family
 * that booked a free class online has a lead for each child.
 */
async function leadsOnForm(client: Sql, locationId: string, guardian: Guardian, students: Student[], leadId: string | null): Promise<Array<{ id: string; student: number }>> {
  const own = leadId ? (await client.query(`select id, first_name, last_name, child_name, email, phone from leads where id = $1 and location_id = $2`, [leadId, locationId])).rows[0] : null;
  const out = new Map<string, number>();
  if (own) {
    const child = own.first_name ? { first: String(own.first_name), last: String(own.last_name || '') } : nameParts(own.child_name);
    out.set(String(own.id), Math.max(0, students.findIndex(student => !!child.first && sameChild(child, student))));
  }
  if (isFirstClassSchool(locationId)) {
    for (const contact of [guardian, ...(own ? [{ email: String(own.email || ''), phone: String(own.phone || '') }] : [])]) {
      // The same order as an online booking: the family first, then its leads.
      await lockFamily(client, locationId, contact);
      for (const lead of await familyLeads(client, locationId, contact)) {
        const student = students.findIndex(row => !!lead.first && sameChild(lead, row));
        if (student >= 0 && !out.has(lead.id)) out.set(lead.id, student);
      }
    }
  }
  const still = (await client.query(
    `select id from leads where id = any($1::uuid[]) and (id = $2::uuid or (pipeline_status not in ('lost', 'converted') and converted_member_id is null)) order by id for update`, [[...out.keys()], leadId],
  )).rows;
  return still.map(row => ({ id: String(row.id), student: out.get(String(row.id))! }));
}

export async function enrollHousehold(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: AdsEnv & ChargeEnv): Promise<DispatchResult> {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const locationId = text(body.locationId);
  const who = assertEnroller(actor, locationId);
  const today = chicagoToday();
  const guardian = cleanGuardian(body.guardian);
  const rows = Array.isArray(body.students) ? body.students : [];
  if (!rows.length || rows.length > 8) throw new CrmError(400, 'bad_student', 'Add at least one student.');
  const students = rows.map(row => cleanStudent(row, today));
  const { firstPaymentOn, discount } = cleanTerms(body, who, today);
  const leadId = body.leadId ? assertUuid(String(body.leadId)) : null;
  const requestId = body.requestId ? assertUuid(String(body.requestId)) : null;

  let leadEmail = '';
  let out!: { familyId: string; existing: boolean; members: unknown[]; billingReady: boolean };
  try {
    out = await withTx(pool, async (client: Sql) => {
      const leads = await leadsOnForm(client, locationId, guardian, students, leadId);
      if (leadId) {
        const lead = (await client.query(`select location_id, pipeline_status, email, converted_member_id::text as member_id from leads where id = $1 for update`, [leadId])).rows[0];
        if (!lead || String(lead.location_id) !== locationId) throw new CrmError(404, 'not_found', 'That lead is not at this school.');
        if (lead.pipeline_status === 'converted') throw new CrmError(409, 'already_member', 'This lead is already a member.', lead.member_id ? { memberId: lead.member_id } : {});
        leadEmail = String(lead.email || '');
      }
      if (requestId) {
        const request = (await client.query(`select location_id, status from enrollment_requests where id = $1 for update`, [requestId])).rows[0];
        if (!request || String(request.location_id) !== locationId) throw new CrmError(404, 'not_found', 'Not found.');
        if (request.status !== 'new') throw new CrmError(409, 'already_done', 'Someone already finished this request.');
      }
      const { familyId, existing } = await matchHousehold(client, guardian, joinName(students[0].first, students[0].last));
      const members: Array<{ memberId: string; introCredit?: unknown } & Record<string, unknown>> = [];
      let billingReady = true;
      const asked = await requestChild(client, requestId);
      const now = new Date();
      for (const student of students) {
        const plan = await planToSell(client, who, student.planId, locationId, { hold: true });
        await assertThreeXAge(client, { planId: plan.id, students: [{ name: student.first, birthDate: student.birthDate }], audience: 'staff', noBirth: 'refuse' });
        const amountCents = lessDiscount(plan.amount_cents, discount);
        if (student.quotedCents !== null && student.quotedCents !== amountCents) throw priceMoved();
        const { memberId, enrolledAt, enrolledSchool } = await saveStudent(client, familyId, locationId, student);
        if (enrolledAt) {
          throw new CrmError(409, 'already_member', `${student.first} already has a membership at ${enrolledAt}. Nothing new was saved.`,
            canSeeLocation(who, String(enrolledSchool)) ? { memberId } : {});
        }
        // Decided before the trial is replaced and the lead is converted, because both are how we know.
        const ask: IntroAsk = {
          locationId, planName: plan.name, program: String(plan.program || ''), amountCents, memberId, familyId, guardianEmail: guardian.email, child: student,
          leadId, requestId: students.length === 1 || student.first.toLowerCase() === asked ? requestId : null, answer: student.introOn, who: 'staff', now,
          onlyStudent: students.length === 1,
        };
        const intro = await decideIntro(client, ask, student.quotedCreditCents);
        await client.query(
          `update memberships set status = 'superseded'
            where status = 'trial' and id in (select membership_id from membership_members where member_id = $1)`,
          [memberId],
        );
        const membershipId = String((await client.query(
          `insert into memberships
             (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, discount_bps, billing_starts_on_first_checkin)
           values ($1, $2, $3, 'active', 'lvlup', $4::date, $5::date, $5::date, $6, $7) returning id`,
          [familyId, locationId, plan.id, today, firstPaymentOn, discount * 100, plan.start_on_first_checkin === true],
        )).rows[0].id);
        await client.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, memberId]);
        if (!await startBilling(client, membershipId, amountCents)) billingReady = false;
        const introCreditGiven = await giveIntroCredit(client, intro, ask, { memberId, familyId, membershipId, firstPaymentOn, hasSchedule: amountCents > 0, by: who.email });
        await client.query(
          `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
           values ($1, 'member_enrolled', 'member', $2, $3, $4::jsonb)`,
          [who.email, memberId, locationId, JSON.stringify({
            membershipId, planId: plan.id, amountCents, discountPercent: discount, leadId, requestId,
            ...(introCreditGiven.introCredit ? { introCredit: { ...introCreditGiven.introCredit, introOn: intro.introOn, answer: student.introOn } } : {}),
          })],
        );
        members.push({
          memberId, membershipId, name: joinName(student.first, student.last), planName: plan.name, amountCents,
          pays: payWords(plan.interval), nextPaymentOn: billAfter(firstPaymentOn, plan.interval), ...introCreditGiven,
        });
      }
      for (const { id, student } of leads) {
        const { memberId } = members[student];
        await client.query(`update leads set pipeline_status = 'converted', status = 'enrolled', converted_member_id = $2 where id = $1`, [id, memberId]);
        await copyLeadWaivers(client, id, familyId, memberId, locationId);
        await client.query(`update attributions set family_id = $2, member_id = $3 where lead_id = $1`, [id, familyId, memberId]);
      }
      if (requestId) {
        await client.query(
          `update enrollment_requests set status = 'enrolled', family_id = $2, decided_by = $3, decided_at = now() where id = $1`,
          [requestId, familyId, who.email],
        );
      }
      // Who sent them. Nothing here can stop the enrollment, and nothing is saved while the switch is off.
      await linkReferral(client, {
        familyId, memberId: members[0].memberId, locationId, leadIds: [...new Set([...(leadId ? [leadId] : []), ...leads.map(row => row.id)])], email: guardian.email, phone: guardian.phone,
        code: await requestCode(client, requestId), sentBy: await senderPicked(client, who, body.sentBy), by: who.email, byOwner: isOwnerActor(who),
      });
      // Each child has a request of their own. One that somebody else is finishing now is left to them.
      const emails = await familyEmails(client as unknown as Queryable, familyId, guardian.email);
      for (const student of students.filter((_, i) => members[i].introCredit)) {
        await client.query(
          `update enrollment_requests set status = 'enrolled', family_id = $4, decided_by = $5, decided_at = now()
            where id in (select r.id from enrollment_requests r where ${WAITING_REQUEST} for update skip locked)`,
          [locationId, emails, student.first.toLowerCase(), familyId, who.email],
        );
      }
      return { familyId, existing, members, billingReady };
    });
  } catch (err) {
    // An answer can get lost after the save. The desk opens the student instead of typing them in again.
    if (err instanceof CrmError && err.code === 'already_member' && err.details?.memberId) {
      return { status: 409, body: { error: { code: err.code, message: err.message }, memberId: err.details.memberId } };
    }
    rethrowDb(err);
  }
  if (leadId && adsConversionsEnabled(env)) {
    // The family is saved. A missed ad report must not look like a failed enrollment.
    await queueAdStage(pool, { leadId, locationId, stage: 'enrolled', actionSource: 'system_generated', email: leadEmail }).catch(() => {});
  }
  try {
    for (const row of (out.members as Array<{ memberId: string }>)) {
      const lead = (await pool.query(`select id from leads where converted_member_id = $1`, [row.memberId])).rows[0];
      if (lead) await afterLeadEnrolled(pool, String(lead.id));
    }
    if (leadId) await afterLeadEnrolled(pool, leadId);
  } catch {
    /* the family is already saved. A follow-up miss must not undo the enrollment. */
  }
  // The family is saved. If this cannot be read, the desk is told to take payments itself.
  const autoBilling = await schoolsCharging(pool, env, new Date()).then(charging => charging(locationId), () => false);
  const creditCents = await unusedCredit(pool, { familyId: out.familyId, memberIds: (out.members as Array<{ memberId: string }>).map(row => row.memberId), locationId, on: firstPaymentOn }).catch(() => 0);
  // The figure on the screen is the one the billing run will ask for, with any other credit the family has.
  const saved = out.members as Array<{ membershipId: string; amountCents: number; dueCents?: number; otherCreditCents?: number; introCredit?: { takenBy: string; creditCents: number; now: boolean } }>;
  if (saved.some(row => row.introCredit)) {
    const due = await firstPayments(pool, { familyId: out.familyId, locationId, on: firstPaymentOn }).catch(() => new Map());
    for (const row of saved) {
      const line = row.introCredit?.now ? due.get(row.membershipId) : undefined;
      if (line) Object.assign(row, { dueCents: line.dueCents, otherCreditCents: Math.max(0, line.creditCents - Math.min(row.introCredit!.creditCents, row.amountCents)) });
    }
  }
  return {
    status: 201,
    body: {
      persisted: true, charged: false, familyId: out.familyId, existingFamily: out.existing, members: out.members,
      firstPaymentOn, billingReady: out.billingReady, autoBilling, creditCents,
    },
  };
}

/**
 * A website or phone-page signup waits here, one request per student. A second try for the
 * same student updates the first, and every day it was sent is kept for the same-day intro credit.
 * A signup from a texted link is only updated from that link.
 */
export async function saveEnrollmentRequest(db: Sql, row: {
  locationId: string; planId: string | null; term: string; leadId: string | null; guardian: Guardian;
  /** `referral`: the code of the family that sent them. Only while referral links are on. */
  child: { firstName: string; lastName: string; birthDate: string; age: string; referral?: string };
}, now = new Date()): Promise<void> {
  const from = row.leadId ? 'lead:' + row.leadId : 'web:' + row.guardian.email.toLowerCase();
  await db.query(
    `insert into enrollment_requests (location_id, plan_id, term, lead_id, guardian_first_name, guardian_last_name, email, phone, children, request_key, sent_days)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, array[$11::date])
     on conflict (location_id, request_key) where status = 'new' do update
       set plan_id = excluded.plan_id, term = excluded.term, email = excluded.email,
           guardian_first_name = excluded.guardian_first_name, guardian_last_name = excluded.guardian_last_name,
           phone = coalesce(nullif(excluded.phone, ''), enrollment_requests.phone), children = excluded.children,
           sent_days = (select array_agg(distinct d order by d) from unnest(enrollment_requests.sent_days || excluded.sent_days) d)`,
    [
      row.locationId, row.planId, row.term, row.leadId, row.guardian.first, row.guardian.last, row.guardian.email, row.guardian.phone,
      JSON.stringify([row.child]), from + ':' + row.child.firstName.toLowerCase(), chicagoToday(now),
    ],
  );
}

/**
 * POST /v1/enroll/new-lead  { locationId, guardian, student, birthDate or age, trialOn }
 * A walk-in or a phone caller. With a trial date the trial is booked at the same time.
 * Nothing is sent to the family.
 */
export async function addLead(pool: SqlPool, actor: Actor | null, body: Record<string, unknown>, env: MembersPipelineEnv): Promise<DispatchResult> {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const locationId = text(body.locationId);
  const who = assertEnroller(actor, locationId);
  if (env.MEMBERS_PIPELINE_WRITE_ENABLED !== '1') throw new CrmError(503, 'members_pipeline_disabled', 'Adding leads is turned off, so nothing was saved.');
  const g = (body.guardian && typeof body.guardian === 'object' ? body.guardian : {}) as Record<string, unknown>;
  const s = (body.student && typeof body.student === 'object' ? body.student : {}) as Record<string, unknown>;
  const guardian = { first: text(g.firstName), last: text(g.lastName), email: text(g.email, 200).toLowerCase(), phone: '' };
  const child = { first: text(s.firstName), last: text(s.lastName) };
  if (!child.first) throw new CrmError(400, 'bad_student', 'Enter the student’s first name.');
  if (!guardian.first) throw new CrmError(400, 'bad_guardian', 'Enter the parent’s first name. An adult student goes in both places.');
  assertNoPhoneText(joinName(guardian.first, guardian.last));
  assertNoPhoneText(joinName(child.first, child.last));
  if (guardian.email && !EMAIL_RE.test(guardian.email)) throw new CrmError(400, 'bad_email', 'That email does not look right.');
  if (text(g.phone)) {
    guardian.phone = normalizeDeliveryAddress(g.phone);
    if (!guardian.phone || guardian.phone.includes('@')) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
  }
  if (!guardian.email && !guardian.phone) throw new CrmError(400, 'no_contact', 'Enter a phone number or an email, so somebody can call them back.');
  // A date of birth gives the age. A lead with only an age still works.
  const birthDate = readBirthDate(body.birthDate);
  const age = birthDate ? String(ageOn(birthDate)) : text(body.age, 3);
  if (age && !/^\d{1,3}$/.test(age)) throw new CrmError(400, 'bad_age', 'Enter the age as a number.');
  const trialOn = text(body.trialOn);
  if (trialOn && (!realDay(trialOn) || trialOn < chicagoToday())) throw new CrmError(400, 'bad_date', 'Pick a trial date from today on.');
  const childName = joinName(child.first, child.last);
  try {
    return await withTx(pool, async (client: Sql) => {
      // Two taps, or two people taking the same call, make one lead.
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`new-lead:${locationId}:${childName.toLowerCase()}`]);
      await lockFamily(client, locationId, guardian);
      const twin = (await familyLeads(client, locationId, guardian)).find(lead => sameChild(lead, child));
      if (twin) throw new CrmError(409, 'already_lead', `${childName} is already in your leads. Search for the name above.`);
      const leadId = String((await client.query(
        `insert into leads (location_id, guardian_name, email, phone, child_name, child_age, source, status, pipeline_status, trial_on,
                            first_name, last_name, guardian_first_name, guardian_last_name)
         values ($1, $2, $3, $4, $5, $6, 'desk', $7::lead_status, $8, $9::date, $10, $11, $12, $13) returning id`,
        [
          locationId, joinName(guardian.first, guardian.last), guardian.email || null, guardian.phone || null, childName, age || null,
          trialOn ? 'booked' : 'new', trialOn ? 'trial_booked' : 'new', trialOn || null, child.first, child.last || null, guardian.first, guardian.last || null,
        ],
      )).rows[0].id);
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'lead_added', 'lead', $2, $3, $4::jsonb)`,
        [who.email, leadId, locationId, JSON.stringify({ trialOn: trialOn || null })],
      );
      // Kept only while the switch lead_birth_date is on. The age above is saved either way.
      await keepBirthDate(client, leadId, birthDate);
      return { status: 201, body: { leadId, name: childName, trialOn: trialOn || null, persisted: true, charged: false } };
    });
  } catch (err) {
    rethrowDb(err);
  }
}

export function isEnrollHouseholdPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'enroll') return false;
  if (parts[2] === 'household' || parts[2] === 'quote' || parts[2] === 'new-lead' || parts[2] === 'intro-credit') return method === 'POST' && parts.length === 3;
  if (parts[2] === 'memberships') return method === 'GET' && parts.length === 3;
  if (parts[2] === 'lead') return method === 'GET' && parts.length === 4;
  if (parts[2] !== 'requests') return false;
  return parts.length === 3 ? method === 'GET' : method === 'POST' && parts[4] === 'decline' && parts.length === 5;
}

export async function handleEnrollHousehold(ctx: {
  parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: AdsEnv & ChargeEnv & MembersPipelineEnv;
}): Promise<DispatchResult> {
  if (ctx.parts[2] === 'new-lead') return addLead(ctx.pool, ctx.actor, ctx.body, ctx.env);
  if (ctx.parts[2] === 'household') return enrollHousehold(ctx.pool, ctx.actor, ctx.body, ctx.env);
  if (ctx.parts[2] === 'intro-credit') return saveIntroSetting(ctx.pool, ctx.actor, ctx.body);
  if (ctx.parts[2] === 'quote') return quoteEnrollment(ctx.pool, ctx.actor, ctx.body);
  if (ctx.parts[2] === 'memberships') {
    const locationId = ctx.search.get('locationId') || '';
    return membershipsView(ctx.pool, assertEnroller(ctx.actor, locationId), locationId);
  }
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(ctx.actor);
  if (ctx.parts[2] === 'lead') {
    const row = (await ctx.pool.query(
      `select id, location_id, guardian_name, guardian_first_name, guardian_last_name, first_name, last_name, child_name, email, phone
         from leads where id = $1`,
      [assertUuid(ctx.parts[3])],
    )).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Not found.');
    assertEnroller(ctx.actor, String(row.location_id));
    const parent = nameParts(row.guardian_name);
    const child = row.first_name ? { first: row.first_name, last: row.last_name || '' } : nameParts(row.child_name);
    return {
      status: 200,
      body: {
        leadId: row.id, locationId: row.location_id,
        guardian: { firstName: row.guardian_first_name || parent.first, lastName: row.guardian_last_name || parent.last, email: row.email || '', phone: row.phone || '' },
        students: [{ firstName: child.first, lastName: child.last }],
      },
    };
  }
  if (ctx.parts.length === 5) {
    const id = assertUuid(ctx.parts[3]);
    const row = (await ctx.pool.query(`select location_id from enrollment_requests where id = $1`, [id])).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Not found.');
    const who = assertEnroller(ctx.actor, String(row.location_id));
    const done = await ctx.pool.query(
      `update enrollment_requests set status = 'declined', decided_by = $2, decided_at = now() where id = $1 and status = 'new'`,
      [id, who.email],
    );
    if (!done.rowCount) throw new CrmError(409, 'already_done', 'Someone already finished this request.');
    return { status: 200, body: { persisted: true } };
  }
  const locationId = ctx.search.get('locationId') || '';
  const actor = ctx.actor;
  if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'The front desk or a school lead enrolls students.');
  const rows = (await ctx.pool.query(
    `select r.id, r.location_id, r.plan_id, r.term, case when l.pipeline_status is distinct from 'converted' then r.lead_id end as lead_id, r.guardian_first_name, r.guardian_last_name, r.email, r.phone, r.children,
            p.name as plan_name, to_char(r.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as asked_on
       from enrollment_requests r left join plans p on p.id = r.plan_id left join leads l on l.id = r.lead_id
      where r.status = 'new' and ($1 = '' or r.location_id = $1)
      order by r.created_at limit 200`,
    [locationId],
  )).rows.filter(row => canSeeLocation(actor, String(row.location_id)));
  return {
    status: 200,
    body: {
      requests: rows.map(row => ({
        id: row.id, locationId: row.location_id, planId: row.plan_id, planName: row.plan_name, prepay: row.term === 'prepaid_12mo', leadId: row.lead_id,
        guardian: { firstName: row.guardian_first_name, lastName: row.guardian_last_name, email: row.email, phone: row.phone },
        students: row.children, askedOn: row.asked_on,
      })),
    },
  };
}
