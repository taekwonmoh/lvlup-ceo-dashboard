/**
 * Money per school. A login can have payments, tuition, revenue, billing, and reports
 * at some of its schools and not at others (staff_location_grants.money_access).
 *
 * The router asks here once, right after sign-in. On a money route the login is cut down
 * to the schools where it has the money side, so every list, total, export, and lookup
 * behind that route is cut down with it, and a family or bill at another school answers
 * as if it were not there. The routes in OPEN carry no amounts, or check each school
 * themselves (`canSeeMoney`, `canSeeStatements`, and `moneyPart` in auth.ts).
 *
 * A route nobody has listed counts as money, so a new one starts closed.
 */
import { moneyRefused, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';

/** Second part of the address: /v1/<head>/... */
export const OPEN_HEADS = new Set([
  // People, classes, belts, and the desk. The desk, member, family, HQ, and event pages check each school themselves.
  'achievements', 'attendance', 'audience', 'black-belts', 'bookings', 'check-ins', 'checkins', 'class-bookings', 'class-scheduler',
  'classes', 'custom-statuses', 'desk', 'documents', 'events', 'families', 'family', 'family-holds', 'family-referrals', 'first-classes', 'geo', 'grok-ata',
  'hold-cancel-requests', 'holds', 'hq', 'incidents', 'kiosk-sessions', 'leads', 'legacy', 'legacy-refresh', 'lifelinks', 'member-answers', 'member-automations', 'member-groups', 'members',
  'members.csv', 'midterm-refresh', 'notes', 'parties', 'pathways', 'private-lessons', 'profile', 'promotions', 'rank-events',
  'rank-refresh', 'rank-requests', 'rank-progress', 'ranks', 'retention-radar', 'reviews', 'roster', 'schedule', 'scheduled-cancellations',
  'sessions', 'statuses', 'studio', 'tags', 'testing-events', 'testing-sessions', 'tournaments', 'waivers',
  // The Go Ninja side: check-in, pick-up, and the lists are for every login at the location. The weekly tuition, the next
  // bill, a declined card (after-school.ts), and how a camp or a night was paid (seesPaid in gn-access.ts) check the location.
  'goninja',
  // Who asked on a website and needs a call. The money of the sales table is checked per location (web-requests.ts).
  'web-requests',
  // family-referrals: who sent whom is for the desk. Each amount checks the money side of that school (canSeeMoney).
  // Messages. Amounts are left out of the text at a school without the money side.
  'automation-steps', 'automations', 'broadcasts', 'concierge', 'messages', 'newsletters', 'outbound', 'templates',
  // The login itself, its settings, and setup jobs that keep their own checks.
  'admin', 'auth', 'bot', 'content', 'crm-flags', 'curriculum', 'cycles', 'devices', 'forms', 'import', 'imports', 'integrations', 'jobs', 'locations', 'me',
  'owner',
  'photos', 'public', 'settings', 'social', 'staff', 'staff-schedule', 'tasks', 'timeclock', 'unsubscribe', 'webhooks',
]);

/** Named so a test can tell a route that was thought about from one nobody listed. */
export const MONEY_HEADS = new Set([
  'account-adjustments', 'accounting', 'ads', 'billing', 'booking-options', 'card-update-links', 'charges', 'discounts', 'enroll', 'finance',
  'financials', 'giftcards', 'growth', 'home', 'households', 'installment-plans', 'ledger', 'memberships', 'migration', 'parallel',
  'payment-methods', 'payment-overrides', 'payment-profiles', 'payments', 'payouts', 'payroll', 'plan-catalog', 'platform', 'pos',
  'pro-shop', 'promo-codes', 'promo-redemptions', 'qbo', 'quotes', 'receipts', 'referrals', 'refunds', 'reports', 'retail', 'retention',
  'sale-credits', 'shop', 'tax-rates', 'tuition-credits', 'upgrade-promos',
]);

/** True when a route shows or moves money. */
export function isMoneyPath(method: string, parts: string[], search?: URLSearchParams): boolean {
  const [, head = '', id, action] = parts;
  // Adding a lead, and opening one, is ordinary desk work.
  if (head === 'enroll') return id !== 'new-lead' && id !== 'lead' && id !== 'link' && id !== 'text-link';
  if (head === 'families') return action === 'credits' || action === 'statements';
  if (head === 'members' && id === 'pipeline') return action === 'convert-with-plan';
  if ((head === 'members' && !id) || head === 'members.csv') return !!search?.has('cardExpired');
  if (head === 'admin') return id === 'billing';
  if (head === 'studio') return id === 'growth';
  if (head === 'imports') return id === 'payment-crosswalk';
  return !OPEN_HEADS.has(head);
}

/** Books kept for every school together. They cannot be cut down to one, so they need the money side everywhere. */
function isWholeBusinessPath(parts: string[]): boolean {
  const [, head, id] = parts;
  return head === 'finance' || head === 'migration' || head === 'qbo'
    || (head === 'financials' && String(id || '').startsWith('quickbooks')) || (head === 'billing' && id === 'shadow');
}

/**
 * The login a route should run with. Everyone whose money side reaches all of their
 * schools is returned unchanged.
 */
export function actorForRoute(method: string, parts: string[], actor: Actor, search: URLSearchParams): Actor {
  const schools = actor.moneySchools;
  if (!schools || actor.role !== 'staff' || !isMoneyPath(method, parts, search)) return actor;
  for (const name of ['locationId', 'location_id', 'location', 'scope', 'school']) {
    for (const asked of search.getAll(name)) {
      if (actor.locationIds.includes(asked) && !schools.includes(asked)) throw moneyRefused(asked);
    }
  }
  if (!schools.length) throw moneyRefused();
  if (isWholeBusinessPath(parts)) throw new CrmError(403, 'no_money_here', 'This page covers every school together, and payments are not on your login at all of them.');
  return { ...actor, locationIds: schools.slice() };
}
