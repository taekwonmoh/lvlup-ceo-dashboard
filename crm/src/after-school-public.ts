/**
 * After School on goninja.net. No login, and it never charges.
 *
 *   GET  /v1/public/after-school/status      sign up, join the waitlist, or nothing at all
 *   GET  /v1/public/after-school/pay-config  what the card form needs
 *   POST /v1/public/after-school/waitlist    a family gets in line
 *   POST /v1/public/after-school/offer       what a private link is for. The code is in the body
 *   POST /v1/public/after-school/join        sign the waiver, save a card, agree to the weekly price
 *
 * Joining holds the spot, saves the card, and waits for staff. It never makes a student, a membership,
 * or a bill. No answer has a number of children, and a private link shows only what that family gave us.
 * Every price is read here: the page only repeats what it showed, and a different number is refused.
 *
 * Whether we know a child is not for everybody. The waitlist answers everybody the same. A sign-up
 * hears "full" before anything about the child is looked at, and with a spot free, somebody who types a
 * child another email signed up already gets as far as a real card, and is then asked to text us. Only
 * the email of the sign-up itself hears that it is saved.
 */
import { cleanEmail, cleanName } from './events-public.ts';
import {
  agreedSetup, askedAgain, backInLine, billDayFrom, cardMoney, childKeyOf, emailOffer, hashOf, isSchoolWeekday, JOIN_MINUTES, lastBillDay, later, liveRequest, loadRequests, loadSetup, lockSpots, MERCHANT, priceFrom, putInLine, emailWait, startDays, stateOf, taken, waitingCount, type Child, type Request, type Setup,
} from './after-school-spots.ts';
import { emailFamily, joinedWords, yearDay } from './after-school-email.ts';
import { attemptCreateProfile } from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { audit, readKey, refuseCards, type Answer, type Ctx, type Db } from './gn-access.ts';
import { readCare, readWaiver } from './gn-answers.ts';
import { bookSettings, CampRefusal } from './gn-prices.ts';
import { AFTER_SCHOOL_AT, ageOn, isDay, plusDays, shortDay, tidy, weekdayOf } from './gn-words.ts';
import { readPhone, readWords } from './party-book.ts';
import type { PartyDeps } from './party-orders.ts';
import { NOTHING, partyCardForm, type PartyEnv } from './party-times.ts';
import { dollars, PARTY_TEXT } from './party-words.ts';
import { savedMethodLabel } from './pos-method.ts';
import { fetchCustomerProfile } from './authorize.ts';
import { assertCaptcha, assertRateLimit, takeGuess } from './public-guard.ts';
import { withTx, type SqlPool } from './query.ts';
import { readOpaqueData } from './staff-payment-vault.ts';

export const AFTER_SCHOOL_BASE = 'after-school';
const PLACE = AFTER_SCHOOL_AT;
/** How far ahead a family can choose the first day by itself. */
const DAYS_AHEAD = 30;
/** A press that is this fresh may still be saving the card. */
const STILL_SAVING_MS = 60_000;
/** A private link goes out again at most this often, when the family asks on the page. */
const LINK_AGAIN_MS = 3_600_000;

type Body = Record<string, unknown>;
type Input = { method: string; parts: string[]; search: URLSearchParams; body: Body; pool: SqlPool; env: PartyEnv; clientIp?: string; deps?: PartyDeps };
type PublicCtx = Input & { today: string; now: Date; deps: PartyDeps; ip: string; /** On this computer's clock, to know how long the card took. */ startedMs: number };
const isObject = (value: unknown): value is Body => !!value && typeof value === 'object' && !Array.isArray(value);
const bad = (code: string, message: string) => new CampRefusal(400, code, message);
const closed = () => new CampRefusal(403, 'closed', `Signing up on the website is closed right now. Text us at ${PARTY_TEXT}.`);
const full = () => new CampRefusal(409, 'full', 'The last spot was just taken. You can join the waitlist.');
const noLink = () => new CampRefusal(404, 'not_found', `This link does not work. Check that you have all of it, or text us at ${PARTY_TEXT}.`);
const textUs = () => new CampRefusal(409, 'text_us', `We could not finish this online. Text us at ${PARTY_TEXT}, and we will help you.`);

// ---------------------------------------------------------------------------
// What the page says.
// ---------------------------------------------------------------------------

/** The words of the weekly payment box. The page fills in the same four things, and what was agreed to is saved whole. */
export const TERMS = 'I agree that Go Ninja charges this card every Tuesday: {weekly}, from {firstBill} to {lastBill}. {signup}If I already pay Go Ninja with another card or bank account, that one is charged instead. I will tell Go Ninja before my child stops coming.';
export function termsText(terms: { weeklyCents: number; signupCents: number; firstBillOn: string; lastBillOn: string; feeWords: string }): string {
  return TERMS.replace('{weekly}', `${dollars(terms.weeklyCents)}${terms.feeWords ? ` ${terms.feeWords}` : ''} each week`).replace('{firstBill}', yearDay(terms.firstBillOn)).replace('{lastBill}', yearDay(terms.lastBillOn))
    .replace('{signup}', terms.signupCents ? `The first payment also has the one-time ${dollars(terms.signupCents)} signup fee. ` : '');
}

function schoolDayAfter(day: string): string {
  let next = plusDays(day, 1);
  while (!isSchoolWeekday(next)) next = plusDays(next, 1);
  return next;
}
const firstStart = (today: string) => schoolDayAfter(today);
/** The days a family can choose by itself. With a private link, from the day of the offer on. */
const daysToChoose = (db: Db, setup: Setup, today: string, invited: Request | null = null): Promise<string[]> => { const from = invited ? later(invited.offer_starts_on ?? invited.starts_on, today) : firstStart(today); return startDays(db, setup, from, plusDays(invited ? from : today, DAYS_AHEAD)); };

const isOpen = async (db: Db, setup: Setup, startsOn: string, now: Date, except?: string | null) => (await waitingCount(db)) === 0 && (await taken(db, setup, startsOn, now, except)) < setup.spots;

async function status({ pool, today, now }: PublicCtx): Promise<Answer> {
  const setup = await loadSetup(pool), days = setup?.on.staff && (setup.on.wait || setup.on.join) ? await daysToChoose(pool, setup, today) : [];
  if (!setup || !days.length) return { status: 200, body: { on: false } };
  const money = await cardMoney(pool), { waiver } = await bookSettings(pool, PLACE), free = await isOpen(pool, setup, days[0], now);
  return {
    status: 200,
    body: {
      // `closed`: a spot is free and nobody waits, and still nobody can sign up online.
      on: true, state: !free ? 'full' : setup.on.join && waiver ? 'open' : 'closed', waitlist: setup.on.wait,
      weeklyCents: setup.weeklyCents, lvlupOffCents: setup.lvlupOffCents, siblingOffCents: setup.siblingOffCents, signupCents: setup.signupFeeCents, cardFeeWords: money.feeWords,
      lastDay: setup.lastDay, billWeekday: setup.billWeekday, lastBillOn: lastBillDay(setup.lastDay, setup.billWeekday), firstStartOn: days[0], lastStartOn: days.at(-1), startDays: days, offerHours: setup.offerHours, waiver, terms: TERMS,
    },
  };
}

async function payConfig({ pool, env, deps }: PublicCtx): Promise<Answer> {
  if (!(await loadSetup(pool))?.on.join) return { status: 200, body: { ready: false, message: 'Signing up on the website is closed right now.' } };
  return { status: 200, body: { ...await partyCardForm(pool, env, PLACE, deps.fetch) } };
}

// ---------------------------------------------------------------------------
// What a family typed.
// ---------------------------------------------------------------------------

type Typed = { child: Child; school: string | null; grade: string | null; parent: { name: string; email: string; phone: string }; saysLvlup: boolean; saysSibling: boolean };

/** A name goes into an email to an address nobody checked. Some mail apps make a link of "name.com" or "www", so a name has only letters, and no dot with letters after it. */
const isName = (text: string): boolean => /^[\p{L}\p{M}'’‘`"(),.\- ]+$/u.test(text) && !/www|https?/i.test(text) && !/\.\p{L}{2}/u.test(text);

/** A card number in any box is refused before anything is saved, also in the middle of a note. */
function noCards(body: Body): void {
  const { key, code, captcha, captchaToken, opaqueData, ...typed } = body;
  try { refuseCards(typed); } catch { throw bad('card_not_allowed', 'Card numbers are not accepted here. Take the card number out of the text.'); }
}
function readTyped(body: Body, today: string): Typed {
  const child = isObject(body.child) ? body.child : {}, parent = isObject(body.parent) ? body.parent : {};
  const name = (value: unknown, label: string) => {
    const text = tidy(value);
    if (!text || text.length > 40 || !isName(text)) throw bad('bad_child', `Type the child’s ${label}.`);
    return text;
  };
  const first = name(child.first, 'first name'), last = name(child.last, 'last name'), birthDate = child.birthDate;
  const age = isDay(birthDate) && String(birthDate) <= today ? ageOn(birthDate, today) : null;
  if (age === null || age < 4 || age > 17) throw bad('bad_birth_date', `Check the birth date of ${first}.`);
  const school = readWords(child.school, 80, 'The school'), grade = readWords(child.grade, 40, 'The grade');
  if (!school || !grade) throw bad('school_needed', `Type the school and the grade of ${first}.`);
  const parentName = cleanName(parent.name, 'Your name');
  if (!isName(parentName)) throw bad('bad_name', 'Type your first and last name, only with letters.');
  return {
    child: { first, last, birthDate: String(birthDate) }, school, grade,
    parent: { name: parentName, email: cleanEmail(parent.email), phone: readPhone(parent.phone) }, saysLvlup: body.saysLvlup === true, saysSibling: body.saysSibling === true,
  };
}

async function limits(ctx: PublicCtx, what: 'join' | 'wait', email: string, child: Child): Promise<void> {
  const { pool, env, body, ip, deps } = ctx, name = `after-school-${what}`;
  await assertCaptcha(env, String(body.captcha ?? body.captchaToken ?? ''), ip, deps.fetch as Parameters<typeof assertCaptcha>[3]);
  await assertRateLimit(pool, env, { ip: email, endpoint: `${name}:email`, limit: 5 });
  await assertRateLimit(pool, env, { ip, endpoint: `${name}:ip`, limit: 10 });
  await assertRateLimit(pool, env, { ip: childKeyOf(child).slice(0, 32), endpoint: `${name}:child`, limit: 5 });
  // All families share this one, so somebody who hears it did nothing wrong.
  await assertRateLimit(pool, env, { ip: PLACE, endpoint: `${name}:location`, limit: what === 'join' ? 40 : 60 }).catch(err => {
    throw err instanceof CrmError && err.status === 429 ? new CampRefusal(429, 'busy', `We cannot take this online right now. Text us at ${PARTY_TEXT}, and we will help you.`) : err;
  });
}

const asStaffCtx = (ctx: PublicCtx) => ctx as unknown as Pick<Ctx, 'pool' | 'deps'>;

/** The same answer for everybody: a new child, one who is in line, one who has an offer, and one we know. What is different for a child in line is for staff. */
async function getInLine(ctx: PublicCtx): Promise<Answer> {
  const { pool, body, today, now } = ctx, setup = await loadSetup(pool);
  if (!setup?.on.staff || !setup.on.wait) throw closed();
  noCards(body);
  const key = `web-wait:${readKey(body.key)}`, typed = readTyped(body, today), wantsOn = body.wantsOn;
  if (!isDay(wantsOn) || String(wantsOn) <= today || String(wantsOn) > setup.lastDay) throw bad('bad_date', 'Choose the first day you want, from tomorrow on.');
  const line = { ...typed, wantsOn: String(wantsOn), note: readWords(body.note, 500, 'The note') || null };
  await limits(ctx, 'wait', typed.parent.email, typed.child);
  const mail = await withTx(pool, async (client): Promise<{ row: Request; link: boolean } | null> => {
    const locked = await lockSpots(client, now), row = await putInLine(client, line, { source: 'website', key, hash: hashOf(line), by: 'Online', now });
    if (!row) {
      // The same press once more changes nothing.
      if ((await loadRequests(client, 'r.press_key = $2', [key]))[0]) return null;
      const there = await liveRequest(client, childKeyOf(line.child)), state = there ? stateOf(there, now) : null;
      if (!there) return null;
      const own = tidy(there.email).toLowerCase() === typed.parent.email;
      // Only the family itself gives up its place for the end of the line. For another email staff see that somebody asked.
      if (state === 'ran_out' && own) {
        const back = await backInLine(client, there, line.wantsOn, now);
        await askedAgain(client, back, line, now);
        return { row: back, link: false };
      }
      await askedAgain(client, there, line, now);
      // The family of an offer may not have seen the email. The link goes only to the address on the offer.
      if (state !== 'offered' || !locked.on.join || !own || (there.link_sent_at && now.getTime() - new Date(there.link_sent_at).getTime() < LINK_AGAIN_MS)) return null;
      await client.query(`update gn_after_school_requests set link_sent_at = $2, updated_by = 'Online', updated_at = clock_timestamp() where id = $1`, [there.id, now]);
      await audit(client, { by: 'Online', action: 'gn_after_school_asked_again', entity: 'gn_after_school_request', id: there.id, locationId: PLACE, text: `The family of ${there.child_first} ${there.child_last} asked again on the website while a spot is held for them.${locked.on.email ? ' The email with the private link goes out again.' : ' Emails are off. Send them the private link.'}` });
      return { row: there, link: true };
    }
    await audit(client, { by: 'Online', action: 'gn_after_school_waiting', entity: 'gn_after_school_request', id: row.id, locationId: PLACE, text: `${row.child_first} ${row.child_last} joined the After School waitlist on the website.` });
    return { row, link: false };
  });
  if (mail?.link) await emailOffer(asStaffCtx(ctx), setup, mail.row, now);
  else if (mail) await emailWait(asStaffCtx(ctx), setup, mail.row, today);
  return { status: 200, body: { ok: true, first: typed.child.first } };
}

// ---------------------------------------------------------------------------
// A private link.
// ---------------------------------------------------------------------------

async function byCode(ctx: PublicCtx, code: unknown): Promise<Request> {
  const giveBack = await takeGuess(ctx.pool, ctx.env, [{ ip: ctx.ip, endpoint: 'after-school-offer:ip', limit: 60 }]);
  const row = typeof code === 'string' && /^[0-9a-f]{64}$/.test(code) ? (await loadRequests(ctx.pool, 'r.code = $2', [code]))[0] : undefined;
  if (!row) throw noLink();
  await giveBack();
  return row;
}

async function offer(ctx: PublicCtx): Promise<Answer> {
  const { pool, body, now, today } = ctx, row = await byCode(ctx, body.code), setup = await loadSetup(pool), state = stateOf(row, now);
  // Also with sign-up off, and after staff finished it.
  if (state === 'joined' || state === 'enrolled') return { status: 200, body: { state: 'joined' } };
  if (!setup?.on.join) throw closed();
  if (state === 'ran_out') return { status: 200, body: { state: 'ran_out' } };
  if (state === 'removed' || state === 'waiting') throw noLink();
  const money = await cardMoney(pool), { waiver } = await bookSettings(pool, PLACE), days = await daysToChoose(pool, setup, today, row);
  if (!days.length) throw textUs();
  const startsOn = days[0], firstBillOn = billDayFrom(startsOn, setup.billWeekday);
  return {
    status: 200,
    body: {
      state: 'held', until: new Date(row.offer_until).toISOString(), child: { first: row.child_first, last: row.child_last, birthDate: row.birth_date, school: row.school, grade: row.grade }, parent: { name: row.parent_name, email: row.email ?? '', phone: row.phone ?? '' },
      startsOn, lastStartOn: days.at(-1), startDays: days, weeklyCents: row.weekly_cents, signupCents: row.signup_cents, firstBillOn, firstPaymentCents: row.weekly_cents + row.signup_cents, billWeekday: setup.billWeekday, lastBillOn: lastBillDay(setup.lastDay, setup.billWeekday),
      cardFeeWords: money.feeWords, lastDay: setup.lastDay, waiver, terms: TERMS,
    },
  };
}

// ---------------------------------------------------------------------------
// Joining.
// ---------------------------------------------------------------------------

const joinedBody = (setup: Setup, row: Request): Body => ({
  state: 'joined', first: row.child_first, startsOn: row.starts_on, weeklyCents: row.weekly_cents, signupCents: row.signup_cents, firstBillOn: row.first_bill_on, firstPaymentCents: row.weekly_cents + row.signup_cents, lastBillOn: lastBillDay(agreedSetup(setup, row).lastDay, setup.billWeekday), card: savedMethodLabel(row.card_brand, row.card_last4, 'card'),
});

/** The answer to a press that was here before, or null when it is a new one. */
function samePress(row: Request | undefined, hash: string, setup: Setup, now: Date): Answer | null {
  if (!row) return null;
  if (row.join_hash !== hash) throw new CampRefusal(409, 'key_used', 'Refresh the page and start again.');
  if (row.status === 'joined' || row.status === 'enrolled') return { status: 200, body: joinedBody(setup, row) };
  if (row.status === 'joining' && new Date(row.join_until).getTime() - JOIN_MINUTES * 60_000 + STILL_SAVING_MS > now.getTime()) throw new CampRefusal(409, 'still_saving', 'We are still saving your sign-up. Wait a moment, then try again.');
  throw new CampRefusal(409, 'card_again', 'We could not save that card. Enter it again.');
}

async function join(ctx: PublicCtx): Promise<Answer> {
  const { pool, env, body, today, now, deps } = ctx, setup = await loadSetup(pool);
  if (!setup?.on.staff) throw closed();
  noCards(body);
  const key = `web-join:${readKey(body.key)}`, { key: _, captcha: __, captchaToken: ___, opaqueData: ____, ...content } = body, hash = hashOf(content);
  // Asked before anything else: the spot may be gone, by this very press, since the first time.
  const earlier = samePress((await loadRequests(pool, 'r.join_key = $2', [key]))[0], hash, setup, now);
  if (earlier) return earlier;

  const invited = body.code === undefined || body.code === null || body.code === '' ? null : await byCode(ctx, body.code);
  // Signed up with this link already, on another phone, or staff added the child.
  if (invited && ['joined', 'enrolled'].includes(stateOf(invited, now))) return { status: 200, body: { ...joinedBody(setup, invited), card: '' } };
  if (!setup.on.join) throw closed();
  // The spot is held for one child. The name on the offer stays; the parent can correct the rest.
  const typed = readTyped(invited ? { ...body, child: { ...(isObject(body.child) ? body.child : {}), first: invited.child_first, last: invited.child_last, birthDate: invited.birth_date } } : body, today);
  const days = await daysToChoose(pool, setup, today, invited), startsOn = String(body.startsOn ?? '');
  if (!days.length) throw invited ? textUs() : closed();
  const least = days[0], most = days.at(-1)!;
  if (!isDay(startsOn) || startsOn < least || startsOn > most) throw bad('bad_date', `Choose a first day from ${shortDay(least)} to ${shortDay(most)}.`);
  if (!isSchoolWeekday(startsOn)) throw bad('bad_date', `${shortDay(startsOn)} is a ${weekdayOf(startsOn) === 6 ? 'Saturday' : 'Sunday'}. Choose a school day.`);
  if (!days.includes(startsOn)) throw bad('no_school_day', `There is no After School on ${shortDay(startsOn)}. Choose another first day.`);
  const care = readCare(body.care, { first: typed.child.first, last: typed.child.last });
  const { waiver } = await bookSettings(pool, PLACE);
  if (!waiver) throw closed();
  const signed = readWaiver({ waiver }, body.waiver)!, terms = isObject(body.terms) ? body.terms : {};
  const weekly = invited ? Number(invited.weekly_cents) : priceFrom(setup, { lvlup: typed.saysLvlup, sibling: typed.saysSibling }), signup = invited ? Number(invited.signup_cents) : setup.signupFeeCents;
  const firstBillOn = billDayFrom(startsOn, setup.billWeekday), lastBillOn = lastBillDay(setup.lastDay, setup.billWeekday), money = await cardMoney(pool);
  if (terms.agreed !== true) throw bad('must_agree', 'Read about the weekly payment and check the box.');
  if (terms.weeklyCents !== weekly || terms.signupCents !== signup || terms.firstBillOn !== firstBillOn) {
    throw new CampRefusal(409, 'price_changed', 'The price or the first payment changed. Look at it again before you join.', { weeklyCents: weekly, signupCents: signup, firstBillOn, firstPaymentCents: weekly + signup, lastBillOn, cardFeeWords: money.feeWords });
  }
  const opaqueData = readOpaqueData({ opaqueData: body.opaqueData });
  await limits(ctx, 'join', typed.parent.email, typed.child);

  const childKey = childKeyOf(typed.child), values = [
    key, hash, new Date(now.getTime() + JOIN_MINUTES * 60_000), typed.school, typed.grade, typed.parent.name, typed.parent.email, typed.parent.phone, invited ? invited.says_lvlup : typed.saysLvlup, invited ? invited.says_sibling : typed.saysSibling,
    startsOn, firstBillOn, weekly, signup, termsText({ weeklyCents: weekly, signupCents: signup, firstBillOn, lastBillOn, feeWords: money.feeWords }), now, JSON.stringify(care), signed.signer, signed.version, signed.hash, setup.lastDay,
  ];
  const SET = `join_key = $2, join_hash = $3, join_until = $4, school = $5, grade = $6, parent_name = $7, email = $8, phone = $9, says_lvlup = $10, says_sibling = $11, starts_on = $12::date, first_bill_on = $13::date, weekly_cents = $14, signup_cents = $15,
    terms_text = $16, agreed_at = $17, care = $18::jsonb, waiver_signer = $19, waiver_version = $20, waiver_hash = $21, ends_on = $22::date, waiver_at = $17, updated_by = 'Online', updated_at = clock_timestamp()`;

  // 1. The spot, before the card: then the card company is never asked for a child who has none.
  const first = await withTx(pool, async (client): Promise<{ answer: Answer } | { id: string; offerBillOn: string | null } | { taken: Request }> => {
    const locked = await lockSpots(client, now);
    if (!locked.on.join) throw closed();
    const pressed = samePress((await loadRequests(client, 'r.join_key = $2', [key], true))[0], hash, locked, now);
    if (pressed) return { answer: pressed };
    let row = invited ? (await loadRequests(client, 'r.id = $2', [invited.id], true))[0] : await liveRequest(client, childKey);
    const state = row ? stateOf(row, now) : null;
    if (invited) {
      if (state === 'ran_out') throw new CampRefusal(409, 'offer_ran_out', `The time to join with this link is over. Text us at ${PARTY_TEXT}, and we will see if there is still a spot.`);
      if (!row || row.code !== body.code || (state !== 'offered' && state !== 'joining')) throw noLink();
    } else {
      const own = !row || tidy(row.email).toLowerCase() === typed.parent.email;
      // The same child and email again, but another press: the family sees that it is saved, without the card.
      if (row && own && state === 'joined') return { answer: { status: 200, body: { ...joinedBody(locked, row), card: '' } } };
      // Full is full for everybody, and comes before anything about this child. The spot of another email's sign-up counts, so nobody can ask with a name whether that child has one.
      if (!await isOpen(client, locked, startsOn, now, own ? row?.id : null)) throw full();
      if (row && !own) return { taken: row };
    }
    if (row) {
      await client.query(`update gn_after_school_requests set status = 'joining', ${SET} where id = $1`, [row.id, ...values]);
      return { id: row.id, offerBillOn: row.offer_starts_on ? billDayFrom(row.offer_starts_on, locked.billWeekday) : null };
    }
    const id = String((await client.query(
      `insert into gn_after_school_requests (location_id, source, status, child_first, child_last, birth_date, child_key, parent_name, asked_at, created_by, join_key) values ($1, 'website', 'joining', $2, $3, $4::date, $5, $6, $7, 'Online', $8) returning id`,
      [PLACE, typed.child.first, typed.child.last, typed.child.birthDate, childKey, typed.parent.name, now, key])).rows[0].id);
    await client.query(`update gn_after_school_requests set ${SET} where id = $1`, [id, ...values]);
    return { id, offerBillOn: null };
  });
  if ('answer' in first) return first.answer;
  // Another email has this child in line or signed up. The card is asked first, like for everybody, and then a person helps. The card is not used.
  const strangerTo = 'taken' in first ? first.taken : null, id = 'taken' in first ? key : first.id, offerBillOn = 'taken' in first ? null : first.offerBillOn;

  // 2. The card. Nothing is locked, and nothing is charged.
  let card: Awaited<ReturnType<typeof attemptCreateProfile>>;
  try {
    // The request and the press are in it, so the card company never takes two families for one.
    card = await attemptCreateProfile(env, { opaqueData, locationId: PLACE, merchantLocationId: MERCHANT, email: typed.parent.email, description: `After School ${id} ${hash.slice(0, 8)}`, merchantCustomerId: `as${key.replace(/[^a-zA-Z0-9]/g, '').slice(-18)}` }, { fetch: deps.fetch });
    if (!card.customerProfileId || !card.customerPaymentProfileId) throw new CrmError(502, 'no_profile', 'The card was not saved.');
  } catch (err) {
    // The spot is free again at once, or it goes back to being an offer with its own end.
    if (!strangerTo) await pool.query(
      `update gn_after_school_requests set status = case when offer_until is null then 'removed' else 'offered' end, join_until = null, care = null, ends_on = null, starts_on = coalesce(offer_starts_on, starts_on), first_bill_on = coalesce($4::date, first_bill_on), updated_at = clock_timestamp(),
              removed_at = case when offer_until is null then $3::timestamptz end, removed_by = case when offer_until is null then 'Online' end, removed_why = case when offer_until is null then 'The card was not saved' end
        where id = $1 and status = 'joining' and join_key = $2`, [id, key, now, offerBillOn]);
    console.warn(JSON.stringify({ event: 'after_school_card_not_saved', code: err instanceof CrmError ? String(err.details?.gatewayCode || err.code) : 'unknown' }));
    if (err instanceof CrmError && err.status < 500) throw new CampRefusal(402, 'card_refused', 'That card could not be saved. Check it, or use another card.');
    throw new CampRefusal(409, 'card_again', 'We could not save that card. Enter it again.');
  }
  if (strangerTo) {
    await withTx(pool, async client => {
      await lockSpots(client, now);
      const there = (await loadRequests(client, 'r.id = $2', [strangerTo.id], true))[0];
      if (there) await askedAgain(client, there, { ...typed, wantsOn: null, note: null }, now, true);
    });
    throw textUs();
  }
  // Only for showing which card it is. Without it the sign-up still stands.
  const shown = await Promise.resolve().then(() => fetchCustomerProfile(env, { customerProfileId: card.customerProfileId, merchantLocationId: MERCHANT, showExpiry: true }, { fetch: deps.fetch }))
    .then(view => view.paymentMethods.find(one => one.customerPaymentProfileId === card.customerPaymentProfileId) ?? null, () => null);

  // 3. Saved.
  const row = await withTx(pool, async client => {
    const locked = await lockSpots(client, now);
    const row = (await loadRequests(client, 'r.id = $2', [id], true))[0];
    // Another press of the same family took over, or staff removed the line.
    if (!row || row.join_key !== key || row.status !== 'joining') throw new CampRefusal(409, 'card_again', 'We could not save that card. Enter it again.');
    // It took longer than the spot was held for. Then it is only theirs when it is still free.
    if (stateOf(row, new Date(now.getTime() + Date.now() - ctx.startedMs)) !== 'joining' && await taken(client, locked, startsOn, now, id) >= locked.spots) throw full();
    await client.query(
      `update gn_after_school_requests set status = 'joined', join_until = null, customer_profile_id = $2, payment_profile_id = $3, card_brand = $4, card_last4 = $5, card_exp_month = $6, card_exp_year = $7, card_environment = $8, updated_by = 'Online', updated_at = clock_timestamp() where id = $1`,
      [id, card.customerProfileId, card.customerPaymentProfileId, shown?.brand ?? null, shown?.last4 && /^\d{4}$/.test(shown.last4) ? shown.last4 : null, shown?.expMonth ?? null, shown?.expYear ?? null, card.mode === 'live' ? 'live' : 'sandbox']);
    await audit(client, { by: 'Online', action: 'gn_after_school_joined', entity: 'gn_after_school_request', id, locationId: PLACE, text: `${row.child_first} ${row.child_last} signed up for After School on the website, from ${shortDay(startsOn)}.`, more: { weeklyCents: weekly, signupCents: signup, firstBillOn } });
    return (await loadRequests(client, 'r.id = $2', [id]))[0];
  });
  const saved = joinedBody(setup, row);
  await emailFamily(pool, deps.followUp, {
    on: setup.on.email, key: `after-school-joined:${id}`, email: row.email,
    words: joinedWords({ first: row.child_first, parentName: row.parent_name, startsOn, firstBillOn, lastBillOn, weeklyCents: weekly, signupCents: signup, hasFee: money.hasFee, card: String(saved.card) }),
  });
  return { status: 200, body: saved };
}

/** Every refusal says that nothing was charged, because a card is being typed on that page. */
async function plainly(run: () => Promise<Answer>): Promise<Answer> {
  try { return await run(); } catch (err) {
    if (!(err instanceof CrmError)) throw err;
    const slow = err.status === 429 && !(err instanceof CampRefusal), message = slow ? 'You tried this very often. Wait a few minutes, then try again.' : err.message;
    return { status: err.status, body: { error: { code: slow ? 'slow_down' : err.code, message: /charged/i.test(message) ? message : `${message} ${NOTHING}` }, ...(err instanceof CampRefusal ? err.more : {}) } };
  }
}

/** `now` is only for tests about the end of an offer. */
export async function handleAfterSchoolPublic(input: Input, now = new Date()): Promise<Answer> {
  const ctx: PublicCtx = { ...input, body: isObject(input.body) ? input.body : {}, today: chicagoToday(now), now, deps: input.deps ?? {}, ip: String(input.clientIp || ''), startedMs: Date.now() };
  const path = input.parts.slice(3);
  if (path.length === 1) {
    switch (`${input.method} ${path[0]}`) {
      case 'GET status': return plainly(() => status(ctx));
      case 'GET pay-config': return plainly(() => payConfig(ctx));
      case 'POST waitlist': return plainly(() => getInLine(ctx));
      case 'POST offer': return plainly(() => offer(ctx));
      case 'POST join': return plainly(() => join(ctx));
    }
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
