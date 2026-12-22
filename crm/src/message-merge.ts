/**
 * Staff-compose merge tags and sign-up links.
 *
 * Mapping (see members / guardians / families):
 *   {first}        participant first name — the student the message is about
 *                  (members.preferred_name when set, otherwise members.first_name)
 *   {last}         member last name — that same student's members.last_name
 *   {family_last}  family last name — the household payer/primary guardian's
 *                  last name (guardians.last_name via guardian_families.payer),
 *                  falling back to families.display_name
 *
 * {first} stays the staff-compose token. Automation tags {first_name},
 * {last_name}, and {family_last_name} resolve to the same values.
 *
 * A recipient missing a used value is held out of the preview send. The
 * rendered text never keeps a raw tag and never ships a broken sentence.
 */

export const STAFF_MERGE_TAGS = [
  { token: '{first}', key: 'first', label: 'Participant first name' },
  { token: '{last}', key: 'last', label: 'Member last name' },
  { token: '{family_last}', key: 'familyLast', label: 'Family last name' },
] as const;

export type StaffMergeKey = (typeof STAFF_MERGE_TAGS)[number]['key'];

export type MergePerson = {
  id?: string;
  name?: string;
  first?: string | null;
  firstName?: string | null;
  preferred?: string | null;
  preferredName?: string | null;
  last?: string | null;
  lastName?: string | null;
  familyLast?: string | null;
  family_last?: string | null;
  familyLastName?: string | null;
};

export type RenderOk = {
  ok: true;
  text: string;
  missing: StaffMergeKey[];
};

export type RenderHold = {
  ok: false;
  text: string;
  missing: StaffMergeKey[];
};

const TAG_RE = /\{\{?\s*(first_name|family_last_name|family_last|member_last|last_name|first|last)\s*\}?\}/gi;

const ALIAS: Record<string, StaffMergeKey> = {
  first: 'first',
  first_name: 'first',
  last: 'last',
  last_name: 'last',
  member_last: 'last',
  family_last: 'familyLast',
  family_last_name: 'familyLast',
};

function clean(value: unknown): string {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

export function participantFirstName(person: MergePerson | null | undefined): string {
  if (!person) return '';
  return clean(person.preferred || person.preferredName || person.first || person.firstName);
}

export function memberLastName(person: MergePerson | null | undefined): string {
  if (!person) return '';
  return clean(person.last || person.lastName);
}

export function familyLastName(person: MergePerson | null | undefined): string {
  if (!person) return '';
  return clean(person.familyLast || person.family_last || person.familyLastName);
}

export function mergeValues(person: MergePerson | null | undefined): Record<StaffMergeKey, string> {
  return {
    first: participantFirstName(person),
    last: memberLastName(person),
    familyLast: familyLastName(person),
  };
}

export function tagsUsed(template: string): StaffMergeKey[] {
  const found = new Set<StaffMergeKey>();
  String(template || '').replace(TAG_RE, (_all, raw: string) => {
    const key = ALIAS[String(raw || '').toLowerCase()];
    if (key) found.add(key);
    return _all;
  });
  return STAFF_MERGE_TAGS.map(row => row.key).filter(key => found.has(key));
}

export function missingMergeFields(template: string, person: MergePerson | null | undefined): StaffMergeKey[] {
  const values = mergeValues(person);
  return tagsUsed(template).filter(key => !values[key]);
}

export function renderStaffMessage(template: string, person: MergePerson | null | undefined): RenderOk | RenderHold {
  const values = mergeValues(person);
  const missing = missingMergeFields(template, person);
  const text = String(template || '').replace(TAG_RE, (_all, raw: string) => {
    const key = ALIAS[String(raw || '').toLowerCase()];
    if (!key) return '';
    return values[key] || '';
  });
  if (missing.length) return { ok: false, text, missing };
  return { ok: true, text, missing };
}

export function insertAtCursor(
  value: string,
  start: number | null | undefined,
  end: number | null | undefined,
  token: string,
): { value: string; cursor: number } {
  const text = String(value || '');
  const insert = String(token || '');
  const from = start == null || !Number.isFinite(start) ? text.length : Math.max(0, Math.min(text.length, Number(start)));
  const to = end == null || !Number.isFinite(end) ? from : Math.max(from, Math.min(text.length, Number(end)));
  const next = text.slice(0, from) + insert + text.slice(to);
  return { value: next, cursor: from + insert.length };
}

export function smsCountLabel(template: string, person: MergePerson | null | undefined, limit = 480): string {
  const raw = String(template || '');
  const rendered = renderStaffMessage(raw, person);
  const shown = rendered.ok ? rendered.text.length : raw.length;
  const who = person && (person.name || participantFirstName(person))
    ? ' for ' + (person.name || participantFirstName(person))
    : '';
  return shown + '/' + limit + ' characters' + who + ' · tap a name tag to insert it.';
}

export type MissingRecipient = { id: string; name: string; missing: StaffMergeKey[] };

export function missingRecipients(
  template: string,
  people: MergePerson[],
): MissingRecipient[] {
  return (people || []).flatMap(person => {
    const missing = missingMergeFields(template, person);
    if (!missing.length) return [];
    const name = clean(person.name) || [participantFirstName(person), memberLastName(person)].filter(Boolean).join(' ') || clean(person.id) || 'Recipient';
    return [{ id: clean(person.id) || name, name, missing }];
  });
}

export function missingWarning(rows: MissingRecipient[]): string {
  if (!rows.length) return '';
  const names = rows.map(row => row.name).join(', ');
  const n = rows.length;
  return n + ' recipient' + (n === 1 ? '' : 's') + ' missing a name (' + names + '). They stay out of this preview so nobody gets a blank or a raw tag.';
}

/** Event page that actually opens today. Branded /events/<slug> is not live yet. */
export const EVENT_SIGNUP_ORIGIN = 'https://staff.lvlupma.com/crm/preview/event.html';

export function eventSignupUrl(slug: string): string {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) return '';
  return EVENT_SIGNUP_ORIGIN + '?slug=' + encodeURIComponent(cleanSlug);
}

export type SignupLink = {
  id: string;
  group: 'event' | 'membership';
  name: string;
  school: string;
  locationId: string;
  date?: string;
  url: string;
  payOnline: boolean;
};

/**
 * Live membership signup pages verified 2026-12-22. GymDesk still takes the
 * card. CRM public enroll stays gated off and does not charge.
 */
export const MEMBERSHIP_SIGNUP_LINKS: SignupLink[] = [
  { id: 'wk-flex', group: 'membership', name: 'Black Belt Journey', school: 'Waunakee', locationId: 'waunakee', url: 'https://lvlupwaunakee.gymdesk.com/signup/v/Ax182', payOnline: true },
  { id: 'wk-mini', group: 'membership', name: 'Mini Tigers', school: 'Waunakee', locationId: 'waunakee', url: 'https://lvlupwaunakee.gymdesk.com/signup/v/AEG18', payOnline: true },
  { id: 'vr-flex', group: 'membership', name: 'Black Belt Journey', school: 'Verona', locationId: 'verona', url: 'https://lvlupverona.gymdesk.com/signup/v/AbwVO', payOnline: true },
  { id: 'vr-mini', group: 'membership', name: 'Mini Tigers', school: 'Verona', locationId: 'verona', url: 'https://lvlupverona.gymdesk.com/signup/v/6z5rJ', payOnline: true },
  { id: 'em-flex', group: 'membership', name: 'Black Belt Journey', school: 'East Madison', locationId: 'eastmad', url: 'https://lvlupeastmadison.gymdesk.com/signup/v/AyZ0q', payOnline: true },
  { id: 'em-mini', group: 'membership', name: 'Mini Tigers', school: 'East Madison', locationId: 'eastmad', url: 'https://lvlupeastmadison.gymdesk.com/signup/v/Dd808', payOnline: true },
  { id: 'df-flex', group: 'membership', name: 'Black Belt Journey — Flex', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197423', payOnline: true },
  { id: 'df-committed', group: 'membership', name: 'Black Belt Journey — Committed', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197425', payOnline: true },
  { id: 'df-allin', group: 'membership', name: 'Black Belt Journey — All-In', school: 'DeForest', locationId: 'deforest', url: 'https://lvlupdeforest.gymdesk.com/signup?membership_id=197426', payOnline: true },
  { id: 'gnw-move', group: 'membership', name: 'Movement Academy', school: 'Go Ninja Waunakee', locationId: 'goninjaW', url: 'https://goninjawaunakee.gymdesk.com/signup', payOnline: true },
  { id: 'gnv-move', group: 'membership', name: 'Movement Academy', school: 'Go Ninja Verona', locationId: 'goninjaV', url: 'https://goninjaverona.gymdesk.com/signup', payOnline: true },
];

export function insertLinkText(link: { name: string; url: string }, channel: 'sms' | 'email'): string {
  const url = String(link.url || '').trim();
  if (!url) return '';
  if (channel === 'sms') return url;
  const label = String(link.name || 'Sign up').trim() || 'Sign up';
  return label + ': ' + url;
}

export function upcomingEventLinks(
  events: Array<{
    id?: string;
    title?: string;
    slug?: string;
    date?: string;
    endDate?: string;
    locationId?: string;
    status?: string;
    cancelled?: boolean;
  }>,
  today: string,
  schoolName: (locationId: string) => string,
): SignupLink[] {
  const day = String(today || '');
  return (events || []).flatMap(event => {
    if (!event || event.cancelled || event.status === 'cancelled') return [];
    const end = String(event.endDate || event.date || '');
    if (!end || (day && end < day)) return [];
    const url = eventSignupUrl(String(event.slug || ''));
    if (!url) return [];
    const locationId = String(event.locationId || '');
    return [{
      id: String(event.id || event.slug),
      group: 'event' as const,
      name: String(event.title || 'Event'),
      school: schoolName(locationId),
      locationId,
      date: String(event.date || ''),
      url,
      payOnline: false,
    }];
  });
}
