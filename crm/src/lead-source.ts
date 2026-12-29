/**
 * Where a lead came from, in plain words. One place, so the badge on a card, the filter above the
 * list, the search and the lead's own page never disagree.
 *
 * `leads.source` is free text written by many doors: the website forms, the booking page, ad
 * forms, the front desk, and the GymDesk imports. A value nobody listed here is shown as written,
 * with the underscores taken out, and never as a raw code.
 */

export type SourceGroup = 'meta' | 'google' | 'website' | 'desk' | 'gymdesk' | 'referral' | 'party' | 'other';

const EXACT: Record<string, { group: SourceGroup; label: string }> = {
  meta_ad: { group: 'meta', label: 'Meta ad' },
  meta: { group: 'meta', label: 'Meta ad' },
  facebook: { group: 'meta', label: 'Meta ad' },
  instagram: { group: 'meta', label: 'Meta ad' },
  google_ad: { group: 'google', label: 'Google ad' },
  google: { group: 'google', label: 'Google ad' },
  google_ads: { group: 'google', label: 'Google ad' },
  'lvlupma.com': { group: 'website', label: 'Website' },
  website: { group: 'website', label: 'Website' },
  website_form: { group: 'website', label: 'Website form' },
  join_page: { group: 'website', label: 'Join page' },
  'goninja.net': { group: 'website', label: 'goninja.net' },
  chat: { group: 'website', label: 'Website chat' },
  'free-guide': { group: 'website', label: 'Parent guide' },
  'booking-backup': { group: 'website', label: 'Website form' },
  desk: { group: 'desk', label: 'Front desk' },
  staff: { group: 'desk', label: 'Front desk' },
  'walk-in': { group: 'desk', label: 'Walk-in' },
  walk_in: { group: 'desk', label: 'Walk-in' },
  phone: { group: 'desk', label: 'Phone call' },
  gymdesk_visitor: { group: 'gymdesk', label: 'GymDesk sign-up' },
  gymdesk_lead: { group: 'gymdesk', label: 'GymDesk lead' },
  gymdesk: { group: 'gymdesk', label: 'GymDesk' },
  gymdesk_import: { group: 'gymdesk', label: 'GymDesk' },
  referral: { group: 'referral', label: 'Referral' },
  'party guest': { group: 'party', label: 'Party guest' },
  party: { group: 'party', label: 'Party' },
  zapier: { group: 'other', label: 'Other form' },
};

const key = (source: unknown): string => String(source ?? '').trim().toLowerCase();

/** Which filter button a source belongs under. */
export function sourceGroup(source: unknown): SourceGroup {
  const raw = key(source);
  if (!raw) return 'website';
  if (Object.hasOwn(EXACT, raw)) return EXACT[raw].group;
  if (raw.startsWith('form:') || raw.startsWith('web')) return 'website';
  return 'other';
}

/** The words staff read. Never a raw code. */
export function sourceLabel(source: unknown): string {
  const raw = key(source);
  if (!raw) return 'Website';
  if (Object.hasOwn(EXACT, raw)) return EXACT[raw].label;
  if (raw.startsWith('form:')) return 'Website form';
  if (raw.startsWith('web')) return 'Website';
  const words = String(source).trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The filters above the Leads and Trials lists. */
export const SOURCE_FILTERS: ReadonlyArray<SourceGroup> = ['meta', 'google', 'website', 'desk', 'gymdesk'];

/**
 * A WHERE piece for one filter. `column` is the source column and `param` the placeholder of the
 * list from sourceValues(). The website filter also takes the forms, whose names are not listed.
 */
export function sourceFilterSql(group: SourceGroup, column: string, param: string): string {
  const listed = `lower(btrim(coalesce(${column}, ''))) = any (${param}::text[])`;
  if (group !== 'website') return `(${listed})`;
  return `(${listed} or btrim(coalesce(${column}, '')) = '' or lower(${column}) like 'form:%' or lower(${column}) like 'web%')`;
}

export function sourceValues(group: SourceGroup): string[] {
  return Object.keys(EXACT).filter(name => EXACT[name].group === group);
}

export function isSourceFilter(value: string): value is SourceGroup {
  return (SOURCE_FILTERS as readonly string[]).includes(value);
}
