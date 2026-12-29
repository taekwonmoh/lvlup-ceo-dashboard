/** One invented school day, in the shapes the live API answers with. Fake names only. */
import type { Reply } from './live-desk-harness.ts';

export const ANA = '00000000-0000-4000-8000-000000000001';
export const BEN = '00000000-0000-4000-8000-000000000002';
export const CLASS = '00000000-0000-4000-8000-0000000000a1';
export const PARENT = '00000000-0000-4000-8000-0000000000b1';
export const EVENT = '00000000-0000-4000-8000-0000000000e1';
export const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
export const ok = (body: unknown, status = 200): Reply => ({ status, body });
/** A name that would run as code if a screen forgot to escape it. */
const HOSTILE = '<img src=x onerror=alert(1)>';

const at = (time: string) => `${TODAY}T${time}:00.000Z`;
const session = (id: string, title: string, time: string, more = {}) => ({
  id, title, locationId: 'waunakee', date: TODAY, time, dur: 45, capacity: 20, booked: 2, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo', ...more,
});

export const PROFILE = {
  status: 'active', age: 10, birthDate: '2016-05-04', rank: 'Orange Belt', lastPromotedOn: '2026-11-14', program: 'Taekwondo', ataMembershipNumber: '', gymdeskMemberId: '12',
  beltSize: '', uniformSize: '', preferredName: '', gender: '', email: '', medicalNotes: 'Peanuts', address: '1 Oak St, Waunakee, WI 53597',
  addressLine1: '1 Oak St', addressCity: 'Waunakee', addressRegion: 'WI', addressPostal: '53597', memberSince: '2024-09-03', lastClassOn: TODAY, totalClasses: 80, classesLast30: 7,
};

const pipeline = (status: string) => ({
  status, readOnly: false, counts: { leads: 1, trials: 1, active: 2, hold: 1, canceled: 1 },
  rows: status === 'leads' ? [{ id: 'l1', kind: 'lead', name: 'Nia Fox', sourceBadge: 'Website', pipelineStatus: 'new', source: 'website', locationId: 'waunakee', guardianName: 'Lee Fox', childAge: 7, trialOn: null }]
    : [{ id: ANA, kind: 'member', name: 'Ana Alder', status: 'active', locationId: 'waunakee', programLabel: 'Taekwondo', rankLabel: 'Orange Belt' }],
});

const FULL: Record<string, unknown> = {
  '/v1/health': { ok: true, charges: true, billingFlag: '1', posChargesFlag: '1', manualPaymentsFlag: '1', cardOnFileFlag: '1', cardUpdateLinksFlag: '1', staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' },
  '/v1/me': { role: 'staff', platformRole: 'school_lead', email: 'kim@example.test', name: 'Kim Ortega', firstName: 'Kim', locationIds: ['waunakee'] },
  '/v1/staff/me': { email: 'kim@example.test', name: 'Kim Ortega', firstName: 'Kim', role: 'staff', locationIds: ['waunakee', 'verona'], allSchools: true, canFinance: false, canTakeCash: true, canCancelClass: true, moneySchools: null },
  '/v1/me/prefs': { home_school: '' },
  '/v1/members': { members: [
    { id: ANA, firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active', planName: 'Standard', rankName: 'Orange Belt' },
    { id: BEN, firstName: HOSTILE, lastName: 'Birch', locationId: 'verona', status: 'hold', planName: 'Standard' },
  ] },
  '/v1/members/search': { members: [{ id: ANA, name: 'Ana Alder', locationId: 'waunakee', status: 'hold', rank: 'Orange Belt', parent: 'Pat Alder' }] },
  '/v1/desk/today': {
    enabled: true, source: 'crm', live: true, sample: false, asOf: TODAY, month: TODAY.slice(0, 7), revenueCents: 120000, headcount: 2, classesToday: 2, attendanceToday: 1, trialsThisWeek: 1, leads: 1, failedPayments: 2,
    recentCheckins: [{ memberId: BEN, date: TODAY, at: at('22:32'), className: 'Color Belts', locationId: 'waunakee', firstName: HOSTILE, lastName: 'Birch' }],
    schools: [{ locationId: 'waunakee', members: 2 }, { locationId: 'verona', members: 0 }],
    months: ['2026-10', '2026-11', '2026-12'].map((key, i) => ({ key, label: ['Oct', 'Nov', 'Dec'][i], yearLabel: key, revenueCents: 100000 * i, activeStudents: 2, attritionPct: 0, newEnrollments: i, cancels: 0, conversionPct: 0 })), charges: false,
  },
  '/v1/schedule/sessions': { sessions: [session(CLASS, 'Color Belts', '17:15'), session('00000000-0000-4000-8000-0000000000a2', 'Late Class', '23:58', { capacity: 2, waitlisted: 1 })], charges: false, sample: false },
  '/v1/desk/leads': { leads: [{ id: 'l1', first: 'Nia', last: 'Fox', status: 'new', locationId: 'waunakee', source: 'website' }], total: 1 },
  '/v1/hq/summary': { live: true, revenue: {}, brands: [], classesToday: [], upcomingEvents: [], birthdaysInClass: [{ name: 'Ana Alder', date: TODAY, turnsAge: 11, locationId: 'waunakee' }] },
  '/v1/retention-radar': { rows: [{ memberId: ANA, name: 'Ana Alder', locationId: 'waunakee', schoolLabel: 'LVLUP Waunakee', program: 'Taekwondo', rank: 'Orange Belt', daysSince: 16, lastCheckinOn: '2026-12-05', risk: 'urgent', riskLabel: '14+ days absent', snoozed: false, template: { subject: 'We miss you', text: 'Hi Pat, we have missed Ana in class.' } }], summary: { urgent: 1, warning: 0, newMember: 0, snoozed: 0, all: 1, holdReturn: 0, bySchool: [{ locationId: 'waunakee', label: 'LVLUP Waunakee', all: 1, urgent: 1, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0 }] } },
  '/v1/parties/bookings': { bookings: [] },
  '/v1/schedule/will-not-check-in': { days: 14, more: false, students: [] },
  '/v1/desk/events': { charges: false, events: [{ id: EVENT, title: 'Winter Camp', name: 'Winter Camp', type: 'summer_camp', eventType: 'summer_camp', date: '2027-01-20', endDate: '2027-01-22', time: '', locationId: 'waunakee', capacity: 20, registered: 3 }] },
  // Dates with a time on them once stopped every pipeline page from drawing.
  '/v1/events/admin': { events: [{ id: EVENT, name: 'Winter Camp', startsOn: '2027-01-20T06:00:00.000Z', locationId: 'waunakee', eventType: 'summer_camp' }], persisted: true, charges: false },
  '/v1/leads/events': { events: [{ id: EVENT, name: 'Winter Camp', startsOn: '2027-01-20', locationId: 'waunakee', school: 'LVLUP Waunakee', type: 'summer_camp', upcoming: true }] },
  '/v1/ads/report': { rows: [{ locationId: 'waunakee', source: 'google_ad', campaign: 'Winter', leads: 2, trials: 1, showed: 1, enrolled: 0 }] },
  '/v1/geo/students': { total: 2, located: 1, unlocated: 1, clusters: [], points: [{ postal: '53597', count: 1, bySchool: { waunakee: 1 } }] },
  '/v1/reports/funnel': { leads: 4, trials: 2, converted: 1, trialRate: 50, conversionRate: 50, overallRate: 25, bySource: [{ source: 'Website', leads: 4, trials: 2, converted: 1, trialRate: 50, conversionRate: 50, overallRate: 25 }] },
  '/v1/testing-events': { events: [{ id: EVENT, name: 'January Testing', testOn: '2027-01-16', locationId: 'waunakee', status: 'open' }] },
  '/v1/private-lessons/instructors': { instructors: [] },
  '/v1/private-lessons/slots': { slots: [] },
  '/v1/private-lessons/alerts': { on: false, canSwitch: true, emailOn: true, textOn: true, noInstructor: 0, instructors: [], logins: [] },
  '/v1/crm-flags': { flags: { bot_access: false, html_newsletter: false, participant_email: false, session_copy: false, party_concierge: false, first_class_followups: false } },
  '/v1/messages/unread': { unread: 0 },
  '/v1/messages/conversations': { conversations: [] },
  '/v1/messages/history': { messages: [] },
  ['/v1/desk/members/' + ANA]: {
    memberId: ANA, locationId: 'waunakee', upcoming: { amountCents: 17900, nextBillOn: '2027-01-02', planName: 'Standard', membershipStatus: 'active', scheduleId: 's1', canChangePrice: false, gymdeskCollects: true, onlyNext: null }, profile: PROFILE, contacts: [],
    payments: [{ paidOn: '2026-12-02', amountCents: 17900, status: 'paid', kind: 'tuition' }], attendance: [{ className: 'Color Belts', date: '2026-12-22', source: 'checkin' }],
    family: {
      members: [{ id: ANA, firstName: 'Ana', lastName: 'Alder', status: 'active' }],
      guardians: [{ id: PARENT, firstName: 'Pat', lastName: 'Alder', role: 'payer', relationship: 'Mom', phone: '+15555550101', phone2: '', email: 'pat@example.test', secondaryEmail: '', phones: ['+15555550101'], emails: ['pat@example.test'], gets: ['+15555550101', 'pat@example.test'] }],
    },
  },
  ['/v1/members/' + ANA + '/notes']: { notes: [{ id: 'n1', body: 'Prefers to be called after 4.', pinned: true, createdAt: '2026-12-01T18:00:00.000Z', authorName: 'Kim Ortega' }] },
  ['/v1/members/' + ANA + '/scheduled-cancel']: { cancels: [] },
  '/v1/payment-methods': { methods: [{ id: 'pm1', label: 'Visa 1111', isDefault: true, expMonth: 4, expYear: 2029 }] },
  '/v1/installment-plans': { plans: [] },
  '/v1/card-update-links': { links: [] },
  '/v1/incidents': { incidents: [] },
  ['/v1/schedule/sessions/' + CLASS + '/roster']: { sessionId: CLASS, locationId: 'waunakee', title: 'Color Belts', roster: [
    { id: 'b1', status: 'booked', kind: 'member', memberId: ANA, checkedInAt: null, attendance: '', firstName: 'Ana', lastName: 'Alder' },
    { id: 'b2', status: 'booked', kind: 'member', memberId: BEN, checkedInAt: at('22:32'), attendance: 'present', firstName: 'Ben', lastName: 'Birch' },
    { id: 'b3', status: 'booked', kind: 'trial', memberId: '', checkedInAt: null, attendance: '', firstName: 'Nia', lastName: 'Fox' },
    { id: 'b4', status: 'waitlist', kind: 'member', memberId: 'w1', checkedInAt: null, attendance: '', firstName: 'Omar', lastName: 'Reed' },
  ] },
};

let asked = 'leads';
/** Kim has no revenue access, so the server keeps the billing run to itself. */
const NOT_KIMS: Reply = { status: 403, body: { error: { code: 'forbidden', message: 'Your login cannot see billing.' } } };
/** A busy, healthy server. */
export function full(path: string): Reply {
  if (path.startsWith('/v1/admin/billing/')) return NOT_KIMS;
  if (path === '/v1/members/pipeline') return ok(pipeline(asked));
  // A server from before the class list and the members table. The page then uses the lists it always had.
  if (path.startsWith('/v1/desk/class-list/') || path === '/v1/desk/members-list') return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  return ok(FULL[path] ?? {});
}
export function stage(name: string) { asked = name; }

/** The same answers with nothing in the lists. */
export function empty(path: string): Reply {
  if (path.startsWith('/v1/admin/billing/')) return NOT_KIMS;
  const body = path === '/v1/members/pipeline' ? pipeline('leads') : FULL[path];
  if (['/v1/health', '/v1/me', '/v1/staff/me', '/v1/me/prefs'].includes(path)) return ok(body);
  return ok(bare(body ?? {}));
}
function bare(value: unknown): unknown {
  if (Array.isArray(value)) return [];
  if (typeof value === 'number') return 0;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, bare(inner)]));
}
