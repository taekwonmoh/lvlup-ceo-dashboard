/**
 * What a family answers about a child when it books: allergies, the emergency contact, who can
 * pick up, who may not, and the waiver. And how that goes on the child the staff lists show.
 *
 * What a family types is added. It never takes an allergy or a "may not pick up" name away that
 * somebody else wrote, and a page with a private link shows only what that family typed there. When
 * the family saves again, only what it changed counts: somebody staff took off the list, or another
 * emergency contact staff wrote down, is not undone because the family corrects something else.
 */
import { createHash } from 'node:crypto';
import { chicagoToday } from './dates.ts';
import { cleanName } from './events-public.ts';
import { audit, type Db } from './gn-access.ts';
import type { KidRow, MayNot, Person } from './gn-kids.ts';
import { CampRefusal, type BookSettings } from './gn-prices.ts';
import { isFullName, maybeOneName, nameWords, sameName, saysSomething, tidy } from './gn-words.ts';
import { readWords } from './party-book.ts';
import { PARTY_TEXT } from './party-words.ts';
import type { Sql } from './query.ts';

export type Care = { allergies: string | null; noAllergies: boolean; emergencyName: string | null; emergencyPhone: string | null; pickup: Person[]; mayNot: MayNot[]; medicalNotes: string | null };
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
  if (!isFullName(name, about.first, about.last) && !before.some(old => sameName(old.name, name))) throw bad(about, 'full_name_needed', `Type the first and last name. “${name}” cannot stop anybody at the door.`, { name });
  return name;
}

/**
 * `before` is what this family said earlier, for a part of the answers. Without it everything has
 * to be there. `mustAnswer` is off for the desk: a caller can be asked later.
 */
export function readCare(value: unknown, about: About, options: { before?: Care; mustAnswer?: boolean } = {}): Care {
  const body = isObject(value) ? value : {}, before = options.before;
  const has = (key: string) => body[key] !== undefined;
  const care: Care = before ? { ...before, medicalNotes: before.medicalNotes ?? null } : { allergies: null, noAllergies: false, emergencyName: null, emergencyPhone: null, pickup: [], mayNot: [], medicalNotes: null };
  if (has('allergies') || has('noAllergies')) {
    const said = readWords(body.allergies, 500, 'Allergies') || null;
    if (body.noAllergies === true && said) throw bad(about, 'allergies_needed', `Write the allergies of ${about.first}, or choose “No allergies”, not both.`);
    if (said && !saysSomething(said)) throw bad(about, 'say_no_allergies', `If ${about.first} has no allergies, choose “No allergies”.`);
    care.allergies = said;
    care.noAllergies = body.noAllergies === true;
  }
  if (has('medicalNotes')) {
    // Optional. "None" or "n/a" is the same as an empty box: it says nothing, and it never takes anything off the child.
    const notes = tidy(readWords(body.medicalNotes, 1000, 'Medical notes'));
    care.medicalNotes = notes && saysSomething(notes) ? notes : null;
  }
  if (has('emergencyName')) care.emergencyName = tidy(readWords(body.emergencyName, 80, 'The emergency contact')) || null;
  if (has('emergencyPhone')) care.emergencyPhone = phoneOf(body.emergencyPhone, about, 'The emergency phone number');
  if (has('pickup')) {
    care.pickup = people(body.pickup, about, 'The pickup list').map(person => ({
      name: personName(person.name, about), phone: phoneOf(person.phone, about, 'The phone number of a pickup person') || '', relation: tidy(readWords(person.relation, 24, 'How they know the child')),
    }));
  }
  if (has('mayNot')) {
    const next: MayNot[] = [];
    for (const person of people(body.mayNot, about, 'The “may NOT pick up” list').map(person => ({ name: mayNotName(person.name, about, before?.mayNot ?? []), note: readWords(person.note, 200, 'The note') }))) {
      // The same name twice, with something more about it: one name, and both notes.
      const same = next.find(one => sameName(one.name, person.name));
      if (!same) { next.push(person); continue; }
      const both = bothWords(same.note, person.note);
      if (both.length > 200) throw bad(about, 'note_too_long', `${person.name} is on this list already, with a note. Both notes together can be up to 200 letters. Make the new one shorter, or text us at ${PARTY_TEXT}.`, { name: person.name });
      same.note = both;
    }
    // A family adds a name here. Taking one off is for staff, who ask first.
    care.mayNot = [...next, ...(before?.mayNot ?? []).filter(old => !next.some(person => sameName(person.name, old.name)))];
    if (care.mayNot.length > 10) throw bad(about, 'too_long', `The “may NOT pick up” list can have up to 10 names. Text us at ${PARTY_TEXT} to add more.`);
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
  medicalNotes: child.medical_notes ? tidy(child.medical_notes) || null : null,
});
/** A signature counts for one location: each one is another company, with its own waiver. */
export type Signature = { at: string; on: Date; signer: string; version: string };
/** Every signature of a row of gn_order_kids. `orderAt` is the location of the payment. Another one is there when a free credit was used at the other location. */
export const signaturesOf = (child: Record<string, any>, orderAt: string): Signature[] => [
  ...(child.waiver_signed_at ? [{ at: orderAt, on: new Date(child.waiver_signed_at), signer: String(child.waiver_signer), version: String(child.waiver_version) }] : []),
  ...Object.entries((child.waivers ?? {}) as Record<string, { at: string; signer: string; version: string }>).map(([at, one]) => ({ at, on: new Date(one.at), signer: one.signer, version: one.version })),
];
/** The waivers on file for a child of the lists, by location. */
export type WaiverOnFile = { on: string | null; note: string | null };
export const waiversOf = (kid: KidRow | null | undefined): Record<string, WaiverOnFile> => (!kid ? {} : {
  ...Object.fromEntries(Object.entries((kid.waivers ?? {}) as Record<string, Partial<WaiverOnFile>>).map(([at, one]) => [at, { on: one.on ?? null, note: one.note ?? null }])),
  ...(kid.waiver_on || kid.waiver_note ? { [String(kid.location_id)]: { on: kid.waiver_on ?? null, note: kid.waiver_note ?? null } } : {}),
});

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
const has = (list: Array<{ name: string }>, name: string) => list.some(one => sameName(one.name, name));
const without = <T extends { name: string }>(list: T[], names: Array<{ name: string }>) => list.filter(person => !has(names, person.name));

const around = (text: string | null) => `. ${lower(text).replace(/\.+$/, '')}. `;
export const hasAnswer = (text: string | null, answer: string) => around(text).includes(around(answer));
/** The words without one answer in them, or null when nothing else is there. */
function withoutAnswer(text: string | null, answer: string | null): string | null {
  if (!text || !answer || !hasAnswer(text, answer)) return text;
  const at = around(text).indexOf(around(answer)), whole = `. ${tidy(text).replace(/\.+$/, '')}. `;
  return `${whole.slice(0, at)}. ${whole.slice(at + around(answer).length)}`.replace(/^[.\s]+|[.\s]+$/g, '') || null;
}
const allWords = (text: string | null) => lower(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Two texts as one. Nothing is said twice when one of them has the other in it. */
const bothWords = (one: string | null, two: string | null): string => (!two || hasAnswer(one, two) ? one ?? '' : !one || hasAnswer(two, one) ? two : `${one}${/[.!?]$/.test(one) ? '' : '.'} ${two}`);
/** Whether every word of one answer is still somewhere in the other text. */
export const saysAll = (text: string | null, answer: string | null): boolean => { const said = allWords(text); return allWords(answer).every(word => said.includes(word)); };

/** Which answers somebody has seen. A page that saves sends it back, so an older page never puts an older answer on the child. */
export const careVersion = (care: Care): string => createHash('sha256').update(JSON.stringify([
  care.allergies, care.noAllergies, care.emergencyName, care.emergencyPhone, care.pickup.map(person => [person.name, person.phone, person.relation]), care.mayNot.map(person => [person.name, person.note]), care.medicalNotes ?? null,
])).digest('hex').slice(0, 16);

/** The names staff took off the two lists of a child. */
export type TakenOff = { pickup: string[]; mayNot: string[] };
export const takenOffOf = (kid: Pick<KidRow, 'taken_off'> | Record<string, any>): TakenOff => ({ pickup: kid.taken_off?.pickup ?? [], mayNot: kid.taken_off?.mayNot ?? [] });
/** A middle name does not make another person of somebody who was taken off. */
export const wasTakenOff = (names: string[], name: string): boolean => names.some(one => maybeOneName(one, name));
/** What to save after a list changed: who left it, and nobody who is on it again. Null when it stays as it is. */
export function takenOffAfter(kid: KidRow, change: { pickup?: { before: Person[]; after: Person[] }; mayNot?: { before: MayNot[]; after: MayNot[] } }): string | null {
  const now = takenOffOf(kid), next = { ...now };
  for (const key of ['pickup', 'mayNot'] as const) {
    const one = change[key];
    if (one) next[key] = [...new Set([...now[key], ...without<{ name: string }>(one.before, one.after).map(person => person.name)])].filter(name => !one.after.some(person => maybeOneName(person.name, name)));
  }
  const kept = Object.fromEntries(Object.entries(next).filter(([, names]) => names.length)), json = JSON.stringify(kept);
  return json === JSON.stringify(Object.fromEntries(Object.entries(now).filter(([, names]) => names.length))) ? null : json;
}

/** The most letters staff can save as medical notes of one child. A family types up to 1000 with each booking, and they add up. */
export const MEDICAL_MOST = 4000;
type Keep = {
  answers: Care; before: Care | null; by: string; from: string | null; studentSays: string | null; waivers: Signature[];
  /** Allergies another booking of this child still says. They stay when this family takes its own answer back. */
  alsoSaid?: string[];
  /** Medical notes another booking of this child still says. They stay when this family changes its own words. */
  alsoSaidMedical?: string[];
  /** What somebody who is not confirmed typed about a name that is on the “may NOT pick up” list already. It goes in the note of the child, with who typed it, and never next to the name. */
  aboutNot?: MayNot[];
};
/**
 * Adds the answers to a child that is already locked. `before` is what the same family said last
 * time: then only the difference is saved, so a corrected answer replaces its own old one and
 * nothing else. Without it every answer is new. `from` is who booked, written next to a pickup
 * person when the child was here before.
 */
export async function keepAnswers(client: Sql, kid: KidRow, said: Keep): Promise<void> {
  const { answers, before } = said;
  const set: Record<string, unknown> = {};
  const words: string[] = [];
  const onFile = (kid.allergies ?? null) as string | null;
  if (answers.allergies && before?.allergies === answers.allergies) {
    // Not changed. Staff may have written more about it. Only when its words are gone they are added again: that can only make somebody more careful.
    if (!saysAll([onFile, said.studentSays].filter(Boolean).join('. '), answers.allergies)) {
      Object.assign(set, { allergies: bothWords(onFile, answers.allergies), no_allergies_on: null, no_allergies_by: null });
      words.push('allergies');
    }
  } else {
    // Whole answers are compared, so "nuts" is not taken for something in "peanuts". Its own earlier answer goes, unless another booking of the child says it too. What somebody else wrote stays.
    const own = before?.allergies ?? null, others = own && (said.alsoSaid ?? []).some(text => hasAnswer(text, own)) ? onFile : withoutAnswer(onFile, own);
    if (answers.allergies) {
      const next = bothWords(others, answers.allergies);
      if (next !== onFile) {
        Object.assign(set, { allergies: next, no_allergies_on: null, no_allergies_by: null });
        words.push('allergies');
      }
    } else if (answers.noAllergies && !before?.noAllergies) {
      if (!said.studentSays && !kid.no_allergies_on && !others) {
        Object.assign(set, { allergies: null, no_allergies_on: new Date(), no_allergies_by: said.by });
        words.push('no allergies');
      } else if (others && others !== onFile) {
        set.allergies = others;
        words.push('allergies');
      }
    }
  }
  // Medical notes are kept like allergies: new words are added to what is on file. Only the earlier words of
  // this same family make room for its correction, and not when another booking of the child says them too.
  // An empty box, or "none", takes nothing off: only staff take medical notes off a child.
  const notes = answers.medicalNotes, notesOnFile = tidy(kid.medical_notes) || null;
  if (notes && notes !== (before?.medicalNotes ?? null)) {
    const own = before?.medicalNotes ?? null, kept = own && (said.alsoSaidMedical ?? []).some(text => hasAnswer(text, own)) ? notesOnFile : withoutAnswer(notesOnFile, own);
    const next = bothWords(kept, notes);
    if (next !== notesOnFile) {
      set.medical_notes = next;
      words.push('medical notes');
    }
  }
  const contact = (care: Pick<Care, 'emergencyName' | 'emergencyPhone'> | null) => `${lower(care?.emergencyName)}|${care?.emergencyPhone ?? ''}`;
  if (answers.emergencyPhone && contact(answers) !== contact(before) && contact(answers) !== `${lower(kid.emergency_name)}|${kid.emergency_phone ?? ''}`) {
    const earlier = kid.emergency_phone && kid.emergency_phone !== before?.emergencyPhone && kid.emergency_phone !== answers.emergencyPhone ? `Another emergency contact: ${tidy(`${kid.emergency_name ?? ''} ${kid.emergency_phone}`)}` : null;
    set.emergency_name = answers.emergencyName;
    set.emergency_phone = answers.emergencyPhone;
    if (earlier && !String(kid.note ?? '').includes(earlier)) set.note = [kid.note, earlier].filter(Boolean).join('\n');
    words.push('emergency contact');
  }
  const pickup = (Array.isArray(kid.pickup) ? kid.pickup : []) as Person[], mayNot = (Array.isArray(kid.may_not) ? kid.may_not : []) as MayNot[];
  const from = (person: Person): Person => (said.from ? { ...person, relation: [person.relation, 'added online'].filter(Boolean).join(', ') } : person);
  // Who put the name on file, and when: the door asks for a photo ID the same day, while anybody may NOT pick up the child.
  const signed = (person: Person): Person => ({ ...from(person), by: said.by, at: new Date().toISOString() } as Person);
  const earlier = (name: string) => before?.pickup.find(person => sameName(person.name, name));
  const gone = without(before?.pickup ?? [], answers.pickup);
  const nextPickup = [
    ...without(pickup, gone).map(person => {
      const own = earlier(person.name), now = own && answers.pickup.find(one => sameName(one.name, person.name));
      // A new phone number of the same person. One that staff wrote down stays until the family changes its own.
      return own && now && JSON.stringify([own.name, own.phone, own.relation]) !== JSON.stringify([now.name, now.phone, now.relation]) ? { ...person, ...from(now) } : person;
    }),
    ...without(answers.pickup, [...pickup, ...(before?.pickup ?? [])]).map(signed),
  ];
  // Something more about a name that is on the list already goes next to it, and what is there stays.
  const toldNow = (list: MayNot[]) => list.filter(({ name, note }) => tidy(note) && has(mayNot, name) && !(before?.mayNot ?? []).some(one => sameName(one.name, name) && one.note === note) && !mayNot.some(one => sameName(one.name, name) && hasAnswer(one.note, note)));
  const more = toldNow(answers.mayNot);
  const nextMayNot = [...mayNot.filter(old => !more.some(one => sameName(one.name, old.name) && (!tidy(old.note) || hasAnswer(one.note, old.note)))), ...more, ...without(answers.mayNot, [...mayNot, ...(before?.mayNot ?? [])])];
  // One line for each name and booking: a new note takes the place of what the same booking said before, so nobody fills the note of a child by saving again and again.
  for (const { name, note } of toldNow(said.aboutNot ?? [])) {
    const about = (one: string) => `Typed online by ${said.from ?? 'the family'} about ${name}, who may NOT pick up: ${tidy(one)}`, line = about(note), now = String(set.note ?? kid.note ?? '');
    const last = before?.mayNot.find(one => sameName(one.name, name))?.note, old = last ? about(last) : null, lines = now.split('\n');
    if (!lines.includes(line)) { set.note = [...lines.filter(one => one && one !== old), line].join('\n'); words.push('something about who may NOT pick up'); }
  }
  if (JSON.stringify(nextPickup) !== JSON.stringify(pickup)) { set.pickup = JSON.stringify(nextPickup); words.push('who can pick up'); }
  if (JSON.stringify(nextMayNot) !== JSON.stringify(mayNot)) { set.may_not = JSON.stringify(nextMayNot); words.push('who may NOT pick up'); }
  // Nobody is taken off by this. Whoever is put on the list again was confirmed by a person.
  const off = takenOffAfter(kid, { pickup: { before: [], after: nextPickup }, mayNot: { before: [], after: nextMayNot } });
  if (off) set.taken_off = off;
  const filed = waiversOf(kid), elsewhere = { ...(kid.waivers ?? {}) } as Record<string, WaiverOnFile>;
  for (const signed of said.waivers) {
    const there = filed[signed.at];
    if (there?.on && String(there.note ?? '').includes(signed.version)) continue;
    const note = `Signed online by ${signed.signer}, waiver ${signed.version}`;
    if (signed.at === String(kid.location_id)) Object.assign(set, { waiver_on: signed.on, waiver_note: note });
    else {
      elsewhere[signed.at] = { on: chicagoToday(signed.on), note };
      set.waivers = JSON.stringify(elsewhere);
    }
    if (!words.includes('waiver')) words.push('waiver');
  }
  const columns = Object.keys(set);
  if (!columns.length) return;
  const cast = (column: string, i: number) => (column === 'pickup' || column === 'may_not' || column === 'taken_off' || column === 'waivers' ? `$${i}::jsonb` : column === 'waiver_on' || column === 'no_allergies_on' ? `($${i}::timestamptz at time zone 'America/Chicago')::date` : `$${i}`);
  await client.query(
    `update gn_kids set ${columns.map((column, i) => `${column} = ${cast(column, i + 3)}`).join(', ')}, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
    [kid.id, said.by, ...columns.map(column => set[column])]);
  await audit(client, {
    by: said.by, action: 'gn_kid_answered', entity: 'gn_kid', id: String(kid.id), locationId: String(kid.location_id), text: `The family told us: ${words.join(', ')}.`,
    more: { changes: Object.fromEntries(columns.filter(column => column !== 'no_allergies_by' && column !== 'taken_off' && column !== 'medical_notes').map(column => [column, { from: kid[column] ?? null, to: set[column] ?? null }])) },
  });
}
