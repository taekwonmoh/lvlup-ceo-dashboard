/**
 * What a family answers about a child when it books: allergies, the emergency contact, who can
 * pick up, who may not, and the waiver. And how that goes on the child the staff lists show.
 *
 * What a family types is added. It never takes an allergy or a "may not pick up" name away that
 * somebody else wrote, and a page with a private link shows only what that family typed there.
 */
import { createHash } from 'node:crypto';
import { cleanName } from './events-public.ts';
import { audit, type Db } from './gn-access.ts';
import type { KidRow, MayNot, Person } from './gn-kids.ts';
import { CampRefusal, type BookSettings } from './gn-prices.ts';
import { isFullName, nameWords, sameName, saysSomething, tidy } from './gn-words.ts';
import { readWords } from './party-book.ts';
import type { Sql } from './query.ts';

export type Care = { allergies: string | null; noAllergies: boolean; emergencyName: string | null; emergencyPhone: string | null; pickup: Person[]; mayNot: MayNot[] };
export type Signed = { signer: string; version: string; hash: string };
/** Which child a refusal is about. */
export type About = { ref?: string; first: string; last?: string };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bad = (about: About, code: string, message: string, more: Record<string, unknown> = {}) => new CampRefusal(400, code, message, { ...(about.ref ? { ref: about.ref } : {}), ...more });

function phoneOf(value: unknown, about: About, label: string): string | null {
  if (!tidy(value)) return null;
  const digits = String(value).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits.length !== 10) throw bad(about, 'bad_phone', `${label} needs 10 digits.`);
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function people(value: unknown, about: About, label: string): Record<string, unknown>[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw bad(about, 'bad_people', `${label} cannot be read.`);
  if (value.length > 10) throw bad(about, 'too_long', `${label} can have up to 10 names.`);
  return value;
}
function personName(value: unknown, about: About): string {
  const name = tidy(readWords(value, 80, 'A name'));
  if (nameWords(name).join('').length < 2 || /[@<>]|\d{4}/.test(name)) throw bad(about, 'bad_people', 'Type a name for every person on the list.');
  return name;
}

/** "Dad" stops nobody at the door, because nobody there gives that name. One that was saved earlier can stay: then staff ask before anybody leaves with the child. */
function mayNotName(value: unknown, about: About, before: MayNot[]): string {
  const name = personName(value, about);
  if (!isFullName(name, `${about.first} ${about.last ?? ''}`) && !before.some(old => sameName(old.name, name))) throw bad(about, 'full_name_needed', `Type the first and last name. “${name}” cannot stop anybody at the door.`, { name });
  return name;
}

/**
 * `before` is what this family said earlier, for a part of the answers. Without it everything has
 * to be there. `mustAnswer` is off for the desk: a caller can be asked later.
 */
export function readCare(value: unknown, about: About, options: { before?: Care; mustAnswer?: boolean } = {}): Care {
  const body = isObject(value) ? value : {}, before = options.before;
  const has = (key: string) => body[key] !== undefined;
  const care: Care = before ? { ...before } : { allergies: null, noAllergies: false, emergencyName: null, emergencyPhone: null, pickup: [], mayNot: [] };
  if (has('allergies') || has('noAllergies')) {
    const said = readWords(body.allergies, 500, 'Allergies') || null;
    if (body.noAllergies === true && said) throw bad(about, 'allergies_needed', `Write the allergies of ${about.first}, or choose “No allergies”, not both.`);
    if (said && !saysSomething(said)) throw bad(about, 'say_no_allergies', `If ${about.first} has no allergies, choose “No allergies”.`);
    care.allergies = said;
    care.noAllergies = body.noAllergies === true;
  }
  if (has('emergencyName')) care.emergencyName = tidy(readWords(body.emergencyName, 80, 'The emergency contact')) || null;
  if (has('emergencyPhone')) care.emergencyPhone = phoneOf(body.emergencyPhone, about, 'The emergency phone number');
  if (has('pickup')) {
    care.pickup = people(body.pickup, about, 'The pickup list').map(person => ({
      name: personName(person.name, about), phone: phoneOf(person.phone, about, 'The phone number of a pickup person') || '', relation: tidy(readWords(person.relation, 24, 'How they know the child')),
    }));
  }
  if (has('mayNot')) {
    const next = people(body.mayNot, about, 'The “may NOT pick up” list').map(person => ({ name: mayNotName(person.name, about, before?.mayNot ?? []), note: readWords(person.note, 200, 'The note') }));
    // A family adds a name here. Taking one off is for staff, who ask first.
    care.mayNot = [...next, ...(before?.mayNot ?? []).filter(old => !next.some(person => sameName(person.name, old.name)))];
    if (care.mayNot.length > 10) throw bad(about, 'too_long', 'The “may NOT pick up” list can have up to 10 names. Call us to add more.');
  }
  const both = care.pickup.find(person => care.mayNot.some(one => sameName(one.name, person.name)));
  if (both) throw bad(about, 'bad_people', `${both.name} is on both lists. Say whether this person can pick up ${about.first}.`);
  if (options.mustAnswer !== false) {
    if (!care.allergies && !care.noAllergies) throw bad(about, 'allergies_needed', `Tell us about allergies for ${about.first}, or choose “No allergies”.`);
    if (!care.emergencyName || !care.emergencyPhone) throw bad(about, 'emergency_needed', `Type the name and phone number of an emergency contact for ${about.first}.`);
  }
  return care;
}

/** What is still missing, in the words of the agreement. */
export const missingOf = (care: Care, waiver: { needed: boolean; signed: boolean }): string[] => [
  ...(care.allergies || care.noAllergies ? [] : ['allergies']), ...(care.emergencyName && care.emergencyPhone ? [] : ['emergency']), ...(waiver.needed && !waiver.signed ? ['waiver'] : []),
];

/** The answers in a row of gn_order_kids. */
export const careOf = (child: Record<string, any>): Care => ({
  allergies: child.allergies ?? null, noAllergies: !!child.no_allergies_on, emergencyName: child.emergency_name ?? null, emergencyPhone: child.emergency_phone ?? null, pickup: child.pickup ?? [], mayNot: child.may_not ?? [],
});
export const waiverOf = (child: Record<string, any>) => (child.waiver_signed_at ? { on: new Date(child.waiver_signed_at), signer: String(child.waiver_signer), version: String(child.waiver_version) } : null);

// ---------------------------------------------------------------------------
// The waiver.
// ---------------------------------------------------------------------------

/** The signature, when these are the words this location has now. Null when it has none: then the family signs at the desk. */
export function readWaiver(settings: Pick<BookSettings, 'waiver'>, value: unknown): Signed | null {
  const { waiver } = settings;
  if (!waiver) return null;
  const body = isObject(value) ? value : {};
  if (body.agreed !== true) throw new CampRefusal(400, 'must_sign', 'Read the waiver, type your name, and check the box.');
  if (body.version !== waiver.version) throw new CampRefusal(409, 'waiver_changed', 'The waiver changed. Read it again and sign.', { waiver });
  return { signer: cleanName(body.signerName, 'The name of the parent who signs'), version: waiver.version, hash: createHash('sha256').update(waiver.text).digest('hex') };
}

// ---------------------------------------------------------------------------
// Putting it on the child.
// ---------------------------------------------------------------------------

/** What the student's page says about allergies, or null. "No allergies" from a family never hides it. */
export async function studentAllergies(db: Db, memberId: unknown): Promise<string | null> {
  if (!memberId) return null;
  const row = (await db.query(`select medical_notes, restrictions from members where id = $1`, [memberId])).rows[0];
  return [row?.medical_notes, row?.restrictions].filter(saysSomething).map(tidy).join('. ') || null;
}

const lower = (text: unknown) => tidy(text).toLowerCase();
const without = <T extends { name: string }>(list: T[], names: Array<{ name: string }>) => list.filter(person => !names.some(one => sameName(one.name, person.name)));

const around = (text: string | null) => `. ${lower(text)}. `;
const hasAnswer = (text: string | null, answer: string) => around(text).includes(around(answer));
/** The words without one answer in them, or null when nothing else is there. */
function withoutAnswer(text: string | null, answer: string | null): string | null {
  if (!text || !answer || !hasAnswer(text, answer)) return text;
  const at = around(text).indexOf(around(answer)), whole = `. ${tidy(text)}. `;
  return `${whole.slice(0, at)}. ${whole.slice(at + around(answer).length)}`.replace(/^[.\s]+|[.\s]+$/g, '') || null;
}

/**
 * Adds the answers to a child that is already locked. `before` is what the same family said last
 * time, so a corrected answer replaces its own old one and nothing else. `from` is who booked,
 * written next to a pickup person when the child was here before.
 */
export async function keepAnswers(client: Sql, kid: KidRow, said: { answers: Care; before: Care | null; by: string; from: string | null; studentSays: string | null; waiver: { on: Date; signer: string; version: string } | null }): Promise<void> {
  const { answers, before } = said;
  const set: Record<string, unknown> = {};
  const words: string[] = [];
  // Whole answers are compared, so "nuts" is not taken for something in "peanuts".
  const others = withoutAnswer(kid.allergies ?? null, before?.allergies ?? null);
  if (answers.allergies) {
    const next = hasAnswer(others, answers.allergies) ? others : [others, answers.allergies].filter(Boolean).join('. ');
    if (next !== kid.allergies) {
      Object.assign(set, { allergies: next, no_allergies_on: null, no_allergies_by: null });
      words.push('allergies');
    }
  } else if (answers.noAllergies && !said.studentSays && !kid.no_allergies_on && !others) {
    Object.assign(set, { allergies: null, no_allergies_on: new Date(), no_allergies_by: said.by });
    words.push('no allergies');
  } else if (answers.noAllergies && others && others !== kid.allergies) {
    // Its own earlier answer goes. What somebody else wrote stays.
    set.allergies = others;
    words.push('allergies');
  }
  if (answers.emergencyPhone && (kid.emergency_phone !== answers.emergencyPhone || lower(kid.emergency_name) !== lower(answers.emergencyName))) {
    const earlier = kid.emergency_phone && kid.emergency_phone !== before?.emergencyPhone ? `Another emergency contact: ${tidy(`${kid.emergency_name ?? ''} ${kid.emergency_phone}`)}` : null;
    set.emergency_name = answers.emergencyName;
    set.emergency_phone = answers.emergencyPhone;
    if (earlier && !String(kid.note ?? '').includes(earlier)) set.note = [kid.note, earlier].filter(Boolean).join('\n');
    words.push('emergency contact');
  }
  const pickup = (Array.isArray(kid.pickup) ? kid.pickup : []) as Person[], mayNot = (Array.isArray(kid.may_not) ? kid.may_not : []) as MayNot[];
  const typedElsewhere = without(pickup, before?.pickup ?? []);
  const nextPickup = [...typedElsewhere, ...without(answers.pickup, typedElsewhere).map(person => (said.from ? { ...person, relation: [person.relation, 'added online'].filter(Boolean).join(', ') } : person))];
  const nextMayNot = [...mayNot, ...without(answers.mayNot, mayNot)];
  if (JSON.stringify(nextPickup) !== JSON.stringify(pickup)) { set.pickup = JSON.stringify(nextPickup); words.push('who can pick up'); }
  if (nextMayNot.length !== mayNot.length) { set.may_not = JSON.stringify(nextMayNot); words.push('who may NOT pick up'); }
  if (said.waiver && (!kid.waiver_on || !String(kid.waiver_note ?? '').includes(said.waiver.version))) {
    set.waiver_on = said.waiver.on;
    set.waiver_note = `Signed online by ${said.waiver.signer}, waiver ${said.waiver.version}`;
    words.push('waiver');
  }
  const columns = Object.keys(set);
  if (!columns.length) return;
  const cast = (column: string, i: number) => (column === 'pickup' || column === 'may_not' ? `$${i}::jsonb` : column === 'waiver_on' || column === 'no_allergies_on' ? `($${i}::timestamptz at time zone 'America/Chicago')::date` : `$${i}`);
  await client.query(
    `update gn_kids set ${columns.map((column, i) => `${column} = ${cast(column, i + 3)}`).join(', ')}, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
    [kid.id, said.by, ...columns.map(column => set[column])]);
  await audit(client, {
    by: said.by, action: 'gn_kid_answered', entity: 'gn_kid', id: String(kid.id), locationId: String(kid.location_id), text: `The family told us: ${words.join(', ')}.`,
    more: { changes: Object.fromEntries(columns.filter(column => column !== 'no_allergies_by').map(column => [column, { from: kid[column] ?? null, to: set[column] ?? null }])) },
  });
}
