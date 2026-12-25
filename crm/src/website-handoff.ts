/**
 * Public CRM replacements for the GymDesk links the website switch PRs still leave behind.
 *
 * lvlupma-website #96 and goninja-website #5 keep these on GymDesk until a public
 * page exists. Each route here is the page those sites can point at. Every flag
 * defaults off. While a flag is off the route validates and describes the switch,
 * and it does not write, charge, or publish a class grid.
 *
 * Shop and prepaid checkout can submit only to the Authorize.net sandbox, and
 * only when PUBLIC_SHOP_ENABLED is on. Live mode is refused. No card number is
 * accepted. Nothing in this file calls GymDesk, Firebase, or a live database.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertFinance, signToken, type Actor } from './auth.ts';
import { AUTHNET_SANDBOX_ENDPOINT, merchantCredentials, type AcceptOpaqueData } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import { findCardPayload } from './card-guard.ts';
import { expandTemplates, openHours, type ClassTemplate } from './class-calendar.ts';
import { CrmError } from './errors.ts';
import { assertCaptcha, assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import type { Sql } from './query.ts';
import { savedSettings } from './school-settings-read.ts';
import { DENIED_PROJECT_REFS } from './test-copy-guard.ts';

export type WebsiteHandoffEnv = PublicGuardEnv & {
  PUBLIC_SCHEDULE_ENABLED?: string;
  PUBLIC_PRINT_SCHEDULE_ENABLED?: string;
  PUBLIC_SHOP_ENABLED?: string;
  PUBLIC_PARTY_WIDGET_ENABLED?: string;
  PUBLIC_SESSION_LINKS_ENABLED?: string;
  PUBLIC_CONTACT_ENABLED?: string;
  ROSTER_FEED_ENABLED?: string;
  FINANCE_SNAPSHOT_ENABLED?: string;
  GONINJA_MEMBER_LOGIN_ENABLED?: string;
  PARTY_PLAYBOOK_ROSTER_ENABLED?: string;
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  ROSTER_FEED_TOKEN?: string;
  DATABASE_URL?: string;
  SUPABASE_URL?: string;
  [key: string]: string | undefined;
};

const on = (value: string | undefined) => value === '1';

export const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'] as const;
export type SchoolId = (typeof SCHOOLS)[number];

const SCHOOL_ALIAS: Record<string, SchoolId> = {
  waunakee: 'waunakee',
  eastmad: 'eastmad',
  eastmadison: 'eastmad',
  'east-madison': 'eastmad',
  verona: 'verona',
  deforest: 'deforest',
  goninjaw: 'goninjaW',
  goninjav: 'goninjaV',
};

export const SCHOOL_LABEL: Record<SchoolId, string> = {
  waunakee: 'LVLUP Waunakee',
  eastmad: 'LVLUP East Madison',
  verona: 'LVLUP Verona',
  deforest: 'LVLUP DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

/** City line only. East Madison is the postal line the sites already use. */
export const SCHOOL_ADDRESS: Record<SchoolId, string> = {
  waunakee: 'Waunakee, WI',
  eastmad: 'Madison, WI 53718',
  verona: 'Verona, WI',
  deforest: 'DeForest, WI',
  goninjaW: 'Waunakee, WI',
  goninjaV: 'Verona, WI',
};

export const HOURS = {
  monThu: '2:00–8:30 PM',
  fri: '3:00–7:30 PM, Waunakee only',
  sat: '9:00 AM–1:00 PM, every school except DeForest',
  sun: 'Closed',
} as const;

const PREVIEW_HOST = 'https://staff.lvlupma.com/crm/preview';

export function schoolId(value: unknown): SchoolId {
  const key = String(value || '').trim().toLowerCase().replace(/\s+/g, '');
  const id = SCHOOL_ALIAS[key];
  if (!id) throw new CrmError(400, 'bad_location', 'Choose a school.');
  return id;
}

function clean(value: unknown, max: number): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function noScheme(value: string, label: string): string {
  if (/(?:tel|sms):/i.test(value)) throw new CrmError(400, 'bad_value', `${label} may not contain a contact-scheme link.`);
  return value;
}

function rejectUnsafe(body: Record<string, unknown>) {
  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted.');
  for (const key of Object.keys(body)) {
    if (/phone|sms|^tel$/i.test(key)) throw new CrmError(400, 'contact_not_allowed', 'This form does not take a phone number.');
  }
}

/** Refuse a worker whose env points at a known live project. The id is not a connection string. */
export function assertNotLiveBackend(env: WebsiteHandoffEnv | undefined) {
  const blob = Object.entries(env || {})
    .filter(([key]) => key === 'DATABASE_URL' || key === 'SUPABASE_URL' || key === 'HYPERDRIVE')
    .map(([, value]) => String(value || ''))
    .join('\n')
    .toLowerCase();
  if (DENIED_PROJECT_REFS.some(ref => blob.includes(ref))) {
    throw new CrmError(403, 'live_backend', 'This endpoint does not write to a live database.');
  }
}

function mondayOf(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const offset = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function chicagoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Sample instructors. These are not a live roster. */
const TEMPLATES: ClassTemplate[] = [
  { id: 'wk-mon', locationId: 'waunakee', title: 'All ranks', weekday: 1, startLocal: '16:00', durationMin: 45, capacity: 20, instructor: 'Alex Moss' },
  { id: 'wk-fri', locationId: 'waunakee', title: 'Family class', weekday: 5, startLocal: '15:00', durationMin: 60, capacity: 20, instructor: 'Ellis Park' },
  { id: 'em-mon', locationId: 'eastmad', title: 'All ranks', weekday: 1, startLocal: '16:00', durationMin: 45, capacity: 16, instructor: 'Rowan Blake' },
  { id: 've-mon', locationId: 'verona', title: 'Leadership', weekday: 1, startLocal: '17:00', durationMin: 45, capacity: 16, instructor: 'Harper Quinn' },
  { id: 'df-mon', locationId: 'deforest', title: 'All ranks', weekday: 1, startLocal: '16:00', durationMin: 45, capacity: 16, instructor: 'Micah Lane' },
  { id: 'gw-sat', locationId: 'goninjaW', title: 'Ninja kids', weekday: 6, startLocal: '09:00', durationMin: 60, capacity: 16, instructor: 'Alex Moss' },
  { id: 'gv-tue', locationId: 'goninjaV', title: 'Ninja kids', weekday: 2, startLocal: '17:00', durationMin: 45, capacity: 16, instructor: 'Ellis Park' },
];

export function hoursFor(locationId: SchoolId) {
  return {
    monThu: HOURS.monThu,
    fri: locationId === 'waunakee' ? '3:00–7:30 PM' : 'Closed',
    sat: locationId === 'deforest' ? 'Closed' : '9:00 AM–1:00 PM',
    sun: HOURS.sun,
    openHours,
  };
}

/** Address and hours a school saved in Settings. */
export type SavedSchoolInfo = { address: string; hours: { monThu: string; fri: string; sat: string; sun: string } };

export function publicSchedule(input: { school: string; week?: string; enabled: boolean; info?: SavedSchoolInfo | null }) {
  const locationId = schoolId(input.school);
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(String(input.week || '')) ? String(input.week) : chicagoToday();
  const from = mondayOf(anchor);
  const through = addDays(from, 6);
  const sessions = input.enabled
    ? expandTemplates({ templates: TEMPLATES.filter(row => row.locationId === locationId), from, through })
    : [];
  const hours = hoursFor(locationId);
  const { openHours: _fn, ...hourText } = hours;
  return {
    enabled: input.enabled,
    disabled: !input.enabled,
    published: input.enabled,
    charged: false as const,
    locationId,
    schoolName: SCHOOL_LABEL[locationId],
    address: input.info?.address ?? SCHOOL_ADDRESS[locationId],
    hours: input.info?.hours ?? hourText,
    weekOf: from,
    through,
    sessions,
    page: `${PREVIEW_HOST}/schedule.html?school=${locationId}`,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function printScheduleHtml(schedule: ReturnType<typeof publicSchedule>): string {
  const rows = schedule.sessions.map(row => {
    return `<tr><td>${escapeHtml(row.date)}</td><td>${escapeHtml(row.startLocal)}–${escapeHtml(row.endLocal)}</td><td>${escapeHtml(row.title)}</td><td>${escapeHtml(row.instructor)}</td></tr>`;
  }).join('');
  const body = schedule.published
    ? `<table><thead><tr><th>Date</th><th>Time</th><th>Class</th><th>Instructor</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No classes this week.</td></tr>'}</tbody></table>`
    : '<p>The printed class list is not published yet.</p>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(schedule.schoolName)} schedule</title>
<style>body{font-family:system-ui,sans-serif;margin:1.5rem;color:#1a2233}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}h1{font-size:1.4rem}@media print{body{margin:.5in}}</style>
</head><body><h1>${escapeHtml(schedule.schoolName)}</h1><p>${escapeHtml(schedule.address)}</p>
<p>Mon–Thu ${escapeHtml(schedule.hours.monThu)}. Fri ${escapeHtml(schedule.hours.fri)}. Sat ${escapeHtml(schedule.hours.sat)}. Sun ${escapeHtml(schedule.hours.sun)}.</p>
<p>Week of ${escapeHtml(schedule.weekOf)}.</p>${body}</body></html>`;
}

type Merch = { slug: string; name: string; category: string; priceCents: number; blurb: string };

const MERCH: Merch[] = [
  { slug: 'white-belt-uniform', name: 'White belt uniform', category: 'Uniforms', priceCents: 4500, blurb: 'Studio pickup. A sample catalog row until the shop flag is on.' },
  { slug: 'training-pads', name: 'Training pads', category: 'Training & Sparring', priceCents: 2800, blurb: 'Studio pickup. A sample catalog row until the shop flag is on.' },
  { slug: 'water-bottle', name: 'Water bottle', category: 'Accessories & Gifts', priceCents: 1200, blurb: 'Studio pickup. A sample catalog row until the shop flag is on.' },
];

type PrepaidOffer = {
  productId: string;
  school: SchoolId;
  slug: string;
  name: string;
  priceCents: number;
  regularCents: number;
  spots: number;
  payments: number;
  round: '25' | '18';
  existingOnly: boolean;
  purchasable: boolean;
  gymdeskUrl: string;
};

function offer(row: Omit<PrepaidOffer, 'slug'>): PrepaidOffer {
  return { ...row, slug: row.productId };
}

/** Public 2027 flyer prices. These are the product URLs prepaid-sale.js links today. */
export const PREPAID_OFFERS: PrepaidOffer[] = [
  offer({ productId: '148936', school: 'waunakee', name: 'Standard Membership', priceCents: 218400, regularCents: 291200, spots: 8, payments: 13, round: '25', existingOnly: false, purchasable: false, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148936' }),
  offer({ productId: '148937', school: 'waunakee', name: 'Athlete Development', priceCents: 272025, regularCents: 362700, spots: 5, payments: 13, round: '25', existingOnly: true, purchasable: false, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148937' }),
  offer({ productId: '148939', school: 'waunakee', name: 'Legacy', priceCents: 281775, regularCents: 375700, spots: 2, payments: 13, round: '25', existingOnly: true, purchasable: false, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-legacy/148939' }),
  offer({ productId: '148940', school: 'waunakee', name: 'Tiger Leaders', priceCents: 242775, regularCents: 323700, spots: 4, payments: 13, round: '25', existingOnly: true, purchasable: false, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-tiger-leaders/148940' }),
  offer({ productId: '148941', school: 'waunakee', name: 'Mini-Tigers', priceCents: 107100, regularCents: 142800, spots: 2, payments: 12, round: '25', existingOnly: false, purchasable: false, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148941' }),
  offer({ productId: '149477', school: 'waunakee', name: 'Standard Membership', priceCents: 238784, regularCents: 291200, spots: 8, payments: 13, round: '18', existingOnly: false, purchasable: true, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/x/149477' }),
  offer({ productId: '149478', school: 'waunakee', name: 'Athlete Development', priceCents: 297414, regularCents: 362700, spots: 4, payments: 13, round: '18', existingOnly: true, purchasable: true, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/x/149478' }),
  offer({ productId: '149479', school: 'waunakee', name: 'Legacy', priceCents: 308074, regularCents: 375700, spots: 2, payments: 13, round: '18', existingOnly: true, purchasable: true, gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/product/x/149479' }),
  offer({ productId: '148942', school: 'verona', name: 'Standard Membership', priceCents: 203775, regularCents: 271700, spots: 5, payments: 13, round: '25', existingOnly: false, purchasable: false, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148942' }),
  offer({ productId: '148943', school: 'verona', name: 'Athlete Development', priceCents: 252525, regularCents: 336700, spots: 3, payments: 13, round: '25', existingOnly: true, purchasable: false, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148943' }),
  offer({ productId: '148944', school: 'verona', name: 'Tiger Leaders', priceCents: 223275, regularCents: 297700, spots: 2, payments: 13, round: '25', existingOnly: true, purchasable: false, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-tiger-leaders/148944' }),
  offer({ productId: '148945', school: 'verona', name: 'Mini-Tigers', priceCents: 107100, regularCents: 142800, spots: 2, payments: 12, round: '25', existingOnly: false, purchasable: false, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148945' }),
  offer({ productId: '149474', school: 'verona', name: 'Standard Membership', priceCents: 222794, regularCents: 271700, spots: 6, payments: 13, round: '18', existingOnly: false, purchasable: true, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/x/149474' }),
  offer({ productId: '149476', school: 'verona', name: 'Athlete Development', priceCents: 276094, regularCents: 336700, spots: 3, payments: 13, round: '18', existingOnly: true, purchasable: true, gymdeskUrl: 'https://lvlupverona.gymdesk.com/product/x/149476' }),
  offer({ productId: '148946', school: 'eastmad', name: 'Standard Membership', priceCents: 194025, regularCents: 258700, spots: 4, payments: 13, round: '25', existingOnly: false, purchasable: true, gymdeskUrl: 'https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148946' }),
  offer({ productId: '148947', school: 'eastmad', name: 'Athlete Development', priceCents: 233025, regularCents: 310700, spots: 2, payments: 13, round: '25', existingOnly: true, purchasable: true, gymdeskUrl: 'https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148947' }),
  offer({ productId: '148948', school: 'eastmad', name: 'Mini-Tigers', priceCents: 107100, regularCents: 142800, spots: 1, payments: 12, round: '25', existingOnly: false, purchasable: true, gymdeskUrl: 'https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148948' }),
  offer({ productId: '148949', school: 'deforest', name: 'Standard Membership', priceCents: 194025, regularCents: 258700, spots: 5, payments: 13, round: '25', existingOnly: false, purchasable: true, gymdeskUrl: 'https://lvlupdeforest.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148949' }),
  offer({ productId: '148950', school: 'deforest', name: 'Athlete Development', priceCents: 242775, regularCents: 323700, spots: 2, payments: 13, round: '25', existingOnly: true, purchasable: true, gymdeskUrl: 'https://lvlupdeforest.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148950' }),
];

const BELT_TEST_NOTE = '2027 tuition includes all belt tests.';

function publicOffer(row: PrepaidOffer) {
  return {
    productId: row.productId,
    slug: row.slug,
    school: row.school,
    name: row.name,
    priceCents: row.priceCents,
    regularCents: row.regularCents,
    spots: row.spots,
    payments: row.payments,
    round: row.round,
    existingOnly: row.existingOnly,
    purchasable: row.purchasable,
    includesBeltTests: true,
    beltTestFeeCents: 0,
    note: BELT_TEST_NOTE,
    page: `${PREVIEW_HOST}/prepaid.html?school=${row.school}&product=${row.productId}`,
  };
}

export function shopCatalog(school: string, info?: SavedSchoolInfo | null) {
  const locationId = schoolId(school);
  return {
    locationId,
    schoolName: SCHOOL_LABEL[locationId],
    address: info?.address ?? SCHOOL_ADDRESS[locationId],
    items: MERCH.map(item => ({ ...item, page: `${PREVIEW_HOST}/shop.html?school=${locationId}&product=${item.slug}` })),
    prepaidPage: `${PREVIEW_HOST}/prepaid.html?school=${locationId}`,
    charged: false as const,
  };
}

export function prepaidCatalog(school: string, info?: SavedSchoolInfo | null) {
  const locationId = schoolId(school);
  const offers = PREPAID_OFFERS.filter(row => row.school === locationId).map(publicOffer);
  return {
    locationId,
    schoolName: SCHOOL_LABEL[locationId],
    address: info?.address ?? SCHOOL_ADDRESS[locationId],
    note: BELT_TEST_NOTE,
    offers,
    charged: false as const,
  };
}

function findMerch(slug: string): Merch | null {
  return MERCH.find(row => row.slug === slug) || null;
}

function findOffer(id: string): PrepaidOffer | null {
  return PREPAID_OFFERS.find(row => row.productId === id) || null;
}

type CheckoutQuote = {
  kind: 'shop' | 'prepaid';
  locationId: SchoolId;
  sku: string;
  name: string;
  amountCents: number;
  email: string;
};

function emailOf(value: unknown): string {
  const email = clean(value, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CrmError(400, 'bad_email', 'Enter an email address.');
  return email;
}

export function quoteCheckout(kind: 'shop' | 'prepaid', body: Record<string, unknown>): CheckoutQuote {
  rejectUnsafe(body);
  const locationId = schoolId(body.school ?? body.locationId);
  const email = emailOf(body.email);
  if (kind === 'shop') {
    const slug = clean(body.slug ?? body.product, 80);
    const item = findMerch(slug);
    if (!item) throw new CrmError(404, 'not_found', 'That shop item is not in the catalog.');
    const qty = Math.round(Number(body.qty ?? 1));
    if (!Number.isFinite(qty) || qty < 1 || qty > 5) throw new CrmError(400, 'bad_qty', 'Quantity has to be from 1 to 5.');
    return { kind, locationId, sku: item.slug, name: item.name, amountCents: item.priceCents * qty, email };
  }
  const productId = clean(body.productId ?? body.product, 20);
  const offerRow = findOffer(productId);
  if (!offerRow || offerRow.school !== locationId) throw new CrmError(404, 'not_found', 'That prepaid pass is not at this school.');
  if (!offerRow.purchasable) throw new CrmError(409, 'unavailable', 'That prepaid pass is not available.');
  return { kind, locationId, sku: offerRow.productId, name: offerRow.name, amountCents: offerRow.priceCents, email };
}

function opaqueOf(body: Record<string, unknown>): AcceptOpaqueData {
  const raw = body.opaqueData;
  const bag = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const dataDescriptor = clean(bag.dataDescriptor, 80);
  const dataValue = clean(bag.dataValue, 4000);
  if (dataDescriptor !== 'COMMON.ACCEPT.INAPP.PAYMENT') {
    throw new CrmError(400, 'bad_payment', 'Checkout accepts an Accept.js token only.');
  }
  if (dataValue.length < 20 || /^\d{13,19}$/.test(dataValue)) {
    throw new CrmError(400, 'bad_payment', 'Checkout accepts an Accept.js token only.');
  }
  return { dataDescriptor, dataValue };
}

export function buildOpaqueChargeRequest(input: {
  apiLoginId: string;
  transactionKey: string;
  amountCents: number;
  invoiceNumber: string;
  opaqueData: AcceptOpaqueData;
}) {
  return {
    createTransactionRequest: {
      merchantAuthentication: { name: input.apiLoginId, transactionKey: input.transactionKey },
      transactionRequest: {
        transactionType: 'authCaptureTransaction',
        amount: (input.amountCents / 100).toFixed(2),
        payment: { opaqueData: input.opaqueData },
        order: { invoiceNumber: input.invoiceNumber },
      },
    },
  };
}

function sandboxEndpoint(env: WebsiteHandoffEnv): string {
  const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
  if (mode === 'live' || env.AUTHORIZENET_LIVE === '1') {
    throw new CrmError(403, 'live_disabled', 'Shop and prepaid checkout stays on the Authorize.net sandbox.');
  }
  if (mode !== 'sandbox') throw new CrmError(400, 'bad_mode', 'AUTHORIZENET_MODE must be sandbox.');
  return AUTHNET_SANDBOX_ENDPOINT;
}

type FetchLike = typeof fetch;

async function submitSandbox(input: {
  env: WebsiteHandoffEnv;
  quote: CheckoutQuote;
  opaqueData: AcceptOpaqueData;
  fetchImpl: FetchLike;
}): Promise<{ approved: boolean; transactionId: string | null; submitted: boolean }> {
  const endpoint = sandboxEndpoint(input.env);
  const merchant = merchantAccountFor(input.quote.locationId).merchantLocationId;
  const creds = merchantCredentials(input.env, merchant);
  if (!creds.apiLoginId || !creds.transactionKey) {
    return { approved: false, transactionId: null, submitted: false };
  }
  const invoiceNumber = (input.quote.kind === 'prepaid' ? 'pp-' : 'shop-') + input.quote.sku.slice(0, 12);
  const request = buildOpaqueChargeRequest({
    apiLoginId: creds.apiLoginId,
    transactionKey: creds.transactionKey,
    amountCents: input.quote.amountCents,
    invoiceNumber,
    opaqueData: input.opaqueData,
  });
  const res = await input.fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const text = await res.text();
  if (!res.ok) throw new CrmError(502, 'gateway_http_error', 'The Authorize.net sandbox returned an error.');
  let parsed: { transactionResponse?: { responseCode?: string; transId?: string; accountNumber?: string } };
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as typeof parsed; }
  catch { throw new CrmError(502, 'gateway_bad_response', 'The Authorize.net sandbox returned an unreadable response.'); }
  const txn = parsed.transactionResponse;
  const approved = txn?.responseCode === '1' && Boolean(txn.transId);
  return { approved, transactionId: approved ? String(txn?.transId) : null, submitted: true };
}

export const PARTY_WIDGETS = {
  D8gKq: { gym: 'D8gKq', locationId: 'goninjaW' as SchoolId, priceCents: 29900, label: 'Go Ninja Waunakee birthday party' },
  leQdd: { gym: 'leQdd', locationId: 'goninjaV' as SchoolId, priceCents: 27900, label: 'Go Ninja Verona birthday party' },
} as const;

export function partyWidget(gym: string, enabled: boolean) {
  const row = PARTY_WIDGETS[gym as keyof typeof PARTY_WIDGETS];
  if (!row) throw new CrmError(404, 'not_found', 'That party widget is not mapped.');
  return {
    ...row,
    schoolName: SCHOOL_LABEL[row.locationId],
    address: SCHOOL_ADDRESS[row.locationId],
    enabled,
    disabled: !enabled,
    bookable: enabled,
    charged: false as const,
    page: `${PREVIEW_HOST}/party-widget.html?gym=${row.gym}`,
    bookPage: `${PREVIEW_HOST}/party-booking.html?location=${row.locationId}`,
  };
}

type SessionLink = {
  sessionId: string;
  scheduleId: string;
  school: SchoolId;
  date: string;
  slug: string;
  title: string;
  gymdeskUrl: string;
};

/** The invitational rows in members-events.js. Session ids are public booking links, not members. */
export const SESSION_LINKS: SessionLink[] = [
  { sessionId: '1721243', scheduleId: '35063', school: 'waunakee', date: '2026-11-14', slug: 'lvlup-invitational-november-2026', title: 'LVLUP Invitational, November', gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/book?date=2026-11-14&s=1721243&schedule=35063' },
  { sessionId: '1721601', scheduleId: '35063', school: 'waunakee', date: '2026-11-14', slug: 'lvlup-invitational-bundle-2026', title: 'LVLUP Invitational, both tournaments', gymdeskUrl: 'https://lvlupwaunakee.gymdesk.com/book?date=2026-11-14&s=1721601&schedule=35063' },
  { sessionId: '1721319', scheduleId: '27821', school: 'eastmad', date: '2026-11-14', slug: 'lvlup-invitational-november-2026', title: 'LVLUP Invitational, November', gymdeskUrl: 'https://lvlupeastmadison.gymdesk.com/book?date=2026-11-14&s=1721319&schedule=27821' },
  { sessionId: '1721593', scheduleId: '27821', school: 'eastmad', date: '2026-11-14', slug: 'lvlup-invitational-bundle-2026', title: 'LVLUP Invitational, both tournaments', gymdeskUrl: 'https://lvlupeastmadison.gymdesk.com/book?date=2026-11-14&s=1721593&schedule=27821' },
  { sessionId: '1721292', scheduleId: '27822', school: 'verona', date: '2026-11-14', slug: 'lvlup-invitational-november-2026', title: 'LVLUP Invitational, November', gymdeskUrl: 'https://lvlupverona.gymdesk.com/book?date=2026-11-14&s=1721292&schedule=27822' },
  { sessionId: '1721585', scheduleId: '27822', school: 'verona', date: '2026-11-14', slug: 'lvlup-invitational-bundle-2026', title: 'LVLUP Invitational, both tournaments', gymdeskUrl: 'https://lvlupverona.gymdesk.com/book?date=2026-11-14&s=1721585&schedule=27822' },
];

export function sessionLink(sessionId: string, enabled: boolean) {
  const row = SESSION_LINKS.find(item => item.sessionId === sessionId);
  if (!row) throw new CrmError(404, 'not_found', 'That session link is not mapped.');
  const path = `/events/${row.slug}?school=${row.school}`;
  return {
    sessionId: row.sessionId,
    scheduleId: row.scheduleId,
    school: row.school,
    date: row.date,
    slug: row.slug,
    title: row.title,
    enabled,
    disabled: !enabled,
    bookable: enabled,
    charged: false as const,
    crmPath: path,
    page: `https://lvlupma.com${path}`,
    preview: `${PREVIEW_HOST}/session.html?s=${row.sessionId}`,
  };
}

const PLAYBOOK_GUESTS = [{ childFirst: 'Riley', childLast: 'Sample' }];

export function partyPlaybookRoster(school: string, enabled: boolean) {
  const locationId = schoolId(school);
  if (locationId !== 'goninjaW' && locationId !== 'goninjaV') {
    throw new CrmError(400, 'bad_location', 'The party playbook roster is a Go Ninja page.');
  }
  return {
    locationId,
    schoolName: SCHOOL_LABEL[locationId],
    enabled,
    disabled: !enabled,
    charged: false as const,
    source: enabled ? 'fixture' as const : null,
    line: enabled ? 'Open the party roster.' : null,
    href: enabled ? `${PREVIEW_HOST}/party-host.html?school=${locationId}` : null,
    count: enabled ? PLAYBOOK_GUESTS.length : 0,
    guests: enabled ? PLAYBOOK_GUESTS : [],
    page: `${PREVIEW_HOST}/party-playbook.html?school=${locationId}`,
  };
}

function tokensEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

type RosterRow = { firstName: string; lastName: string; joined: string; status: string };

function parseRoster(body: Record<string, unknown>, school: SchoolId): RosterRow[] {
  rejectUnsafe(body);
  let records: Array<Record<string, unknown>> = [];
  if (Array.isArray(body.rows)) {
    records = body.rows.filter(row => row && typeof row === 'object') as Array<Record<string, unknown>>;
  } else if (typeof body.csv === 'string') {
    records = parseCsv(body.csv);
  } else {
    throw new CrmError(400, 'bad_roster', 'Send rows or a csv field.');
  }
  if (!records.length) throw new CrmError(400, 'bad_roster', 'The roster feed was empty.');
  if (records.length > 500) throw new CrmError(400, 'bad_roster', 'Send at most 500 rows.');
  return records.map(row => {
    for (const key of Object.keys(row)) {
      if (/phone|sms|^tel$|card|cvv|pan/i.test(key)) throw new CrmError(400, 'contact_not_allowed', 'The roster feed does not take a phone or a card.');
    }
    const firstName = noScheme(clean(row.firstName ?? row['First Name'] ?? row.first, 80), 'First name');
    const lastName = noScheme(clean(row.lastName ?? row['Last Name'] ?? row.last, 80), 'Last name');
    const joined = clean(row.joined ?? row.Joined, 20);
    const status = clean(row.status ?? row.Status, 40);
    if (!firstName || !lastName) throw new CrmError(400, 'bad_roster', 'Each row needs a first and last name.');
    if (joined && !/^\d{4}-\d{2}-\d{2}$/.test(joined)) throw new CrmError(400, 'bad_roster', 'Joined dates use YYYY-MM-DD.');
    if (!/^[a-z][a-z-]{1,30}$/i.test(status)) throw new CrmError(400, 'bad_roster', 'Each row needs a status.');
    if (row.school || row.location) {
      if (schoolId(row.school ?? row.location) !== school) throw new CrmError(400, 'bad_location', 'A row names a different school.');
    }
    return { firstName, lastName, joined, status: status.toLowerCase() };
  });
}

function parseCsv(csv: string): Array<Record<string, unknown>> {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]).map(cell => cell.trim());
  if (headers.some(cell => /phone|sms|tel|card|cvv/i.test(cell))) {
    throw new CrmError(400, 'contact_not_allowed', 'The roster feed does not take a phone or a card.');
  }
  return lines.slice(1).map(line => {
    const cells = splitCsvLine(line);
    const row: Record<string, unknown> = {};
    headers.forEach((header, index) => { row[header] = cells[index] || ''; });
    return row;
  });
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { quoted = !quoted; continue; }
    if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function requireRosterToken(env: WebsiteHandoffEnv, token: string) {
  const expected = String(env.ROSTER_FEED_TOKEN || '');
  if (!expected) throw new CrmError(503, 'feed_unconfigured', 'The roster feed token is not configured.');
  if (!tokensEqual(token, expected)) throw new CrmError(401, 'unauthorized', 'The roster feed token does not match.');
}

async function guardedWrite(env: WebsiteHandoffEnv, pool: Sql | null | undefined, ip: string, endpoint: string, body: Record<string, unknown>) {
  assertNotLiveBackend(env);
  await assertRateLimit(pool as Sql, env, { ip, endpoint });
  await assertCaptcha(env, String(body.turnstileToken ?? body.captchaToken ?? ''), ip);
}

const FINANCE_SCHOOLS: SchoolId[] = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

export async function financeSnapshot(input: {
  actor: Actor;
  month: string;
  enabled: boolean;
  pool?: Sql | null;
  env: WebsiteHandoffEnv;
}) {
  assertFinance(input.actor);
  assertNotLiveBackend(input.env);
  if (!/^\d{4}-\d{2}$/.test(input.month)) throw new CrmError(400, 'bad_month', 'Month uses YYYY-MM.');
  const empty = FINANCE_SCHOOLS.map(locId => ({
    locId,
    expected_billing: null as number | null,
    collected: null as number | null,
    pending: null as number | null,
    is_partial: false,
    paying_members: null as number | null,
    as_of: null as string | null,
  }));
  if (!input.enabled) {
    return { status: 200, body: { enabled: false, disabled: true, charged: false, source: 'crm', liveGymdesk: false, month: input.month, ready: false, locations: empty } };
  }
  const byLoc = new Map(empty.map(row => [row.locId, row]));
  if (input.pool) {
    const found = await input.pool.query(
      `select location_id, expected_billing_cents, collected_cents, pending_cents, paying_members, is_partial, as_of
       from website_finance_snapshot where month_key = $1`,
      [input.month],
    );
    for (const row of found.rows) {
      const locId = String(row.location_id || '') as SchoolId;
      const slot = byLoc.get(locId);
      if (!slot) continue;
      slot.expected_billing = row.expected_billing_cents == null ? null : Number(row.expected_billing_cents);
      slot.collected = row.collected_cents == null ? null : Number(row.collected_cents);
      slot.pending = row.pending_cents == null ? null : Number(row.pending_cents);
      slot.paying_members = row.paying_members == null ? null : Number(row.paying_members);
      slot.is_partial = row.is_partial === true;
      slot.as_of = row.as_of == null ? null : String(row.as_of);
    }
  }
  const locations = [...byLoc.values()];
  const ready = locations.some(row => row.collected != null || row.expected_billing != null);
  return {
    status: 200,
    body: { enabled: true, disabled: false, charged: false, source: 'crm', liveGymdesk: false, month: input.month, ready, locations },
  };
}

export type HandoffResult = { status: number; body: unknown; text?: string; contentType?: string };

export function isWebsiteHandoffPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'public' && parts[2] === 'schedule' && method === 'GET' && (parts.length === 3 || (parts.length === 4 && parts[3] === 'print'))) return true;
  if (parts[1] === 'public' && parts[2] === 'shop' && method === 'GET' && (parts.length === 3 || (parts.length === 5 && parts[3] === 'products'))) return true;
  if (parts[1] === 'public' && parts[2] === 'shop' && parts[3] === 'checkout' && method === 'POST' && parts.length === 4) return true;
  if (parts[1] === 'public' && parts[2] === 'prepaid' && method === 'GET' && parts.length === 3) return true;
  if (parts[1] === 'public' && parts[2] === 'prepaid' && parts[3] === 'checkout' && method === 'POST' && parts.length === 4) return true;
  if (parts[1] === 'public' && parts[2] === 'party-widgets' && method === 'GET' && parts.length === 3) return true;
  if (parts[1] === 'public' && parts[2] === 'sessions' && method === 'GET' && parts.length === 4) return true;
  if (parts[1] === 'public' && parts[2] === 'contact' && method === 'POST' && parts.length === 3) return true;
  if (parts[1] === 'public' && parts[2] === 'goninja' && parts[3] === 'login' && method === 'POST' && parts.length === 5 && (parts[4] === 'otp' || parts[4] === 'session')) return true;
  if (parts[1] === 'public' && parts[2] === 'party-playbook' && parts[3] === 'roster' && method === 'GET' && parts.length === 4) return true;
  if (parts[1] === 'integrations' && parts[2] === 'roster-feed' && (method === 'GET' || method === 'POST') && parts.length === 3) return true;
  return false;
}

export function isFinanceSnapshotPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'finance' && parts[2] === 'snapshot' && parts.length === 3;
}

function sandboxEmail(value: unknown): string {
  const email = emailOf(value);
  if (!email.endsWith('@example.test')) throw new CrmError(403, 'sandbox_only', 'This login accepts a sandbox email only.');
  return email;
}

function previewCode(email: string, secret: string): string {
  if (!secret) throw new CrmError(503, 'sandbox_auth_unconfigured', 'Sandbox sign-in is not configured on this API.');
  return createHmac('sha256', secret).update('goninja-sandbox-otp:' + email).digest('hex').slice(0, 6).toUpperCase();
}

export async function handleWebsiteHandoff(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  body: Record<string, unknown>;
  env: WebsiteHandoffEnv;
  pool?: Sql | null;
  clientIp?: string;
  tokenSecret?: string;
  allowLocalTokens?: boolean;
  rosterToken?: string;
  fetchImpl?: FetchLike;
}): Promise<HandoffResult> {
  const { method, parts, env } = input;
  const ip = String(input.clientIp || '');
  const pool = input.pool;
  const infoFor = async (school: string | null) =>
    pool ? await savedSettings(pool, schoolId(school), 'info') as SavedSchoolInfo | null : null;

  if (parts[1] === 'public' && parts[2] === 'schedule' && method === 'GET') {
    const print = parts[3] === 'print';
    const enabled = print ? on(env.PUBLIC_PRINT_SCHEDULE_ENABLED) : on(env.PUBLIC_SCHEDULE_ENABLED);
    const schedule = publicSchedule({ school: input.search.get('school') || '', week: input.search.get('week') || undefined, enabled, info: await infoFor(input.search.get('school')) });
    if (print && enabled) return { status: 200, body: schedule, text: printScheduleHtml(schedule), contentType: 'text/html; charset=utf-8' };
    return { status: 200, body: schedule };
  }

  if (parts[1] === 'public' && parts[2] === 'shop' && method === 'GET' && parts.length === 3) {
    const catalog = shopCatalog(input.search.get('school') || '', await infoFor(input.search.get('school')));
    const enabled = on(env.PUBLIC_SHOP_ENABLED);
    return { status: 200, body: { ...catalog, enabled, disabled: !enabled, checkout: enabled } };
  }

  if (parts[1] === 'public' && parts[2] === 'shop' && parts[3] === 'products' && method === 'GET') {
    const key = decodeURIComponent(parts[4] || '');
    const merch = findMerch(key);
    if (merch) {
      const locationId = input.search.get('school') ? schoolId(input.search.get('school')) : null;
      return { status: 200, body: { kind: 'shop', ...merch, locationId, charged: false, enabled: on(env.PUBLIC_SHOP_ENABLED) } };
    }
    const prepaid = findOffer(key);
    if (!prepaid) throw new CrmError(404, 'not_found', 'That product is not in the catalog.');
    return { status: 200, body: { kind: 'prepaid', ...publicOffer(prepaid), enabled: on(env.PUBLIC_SHOP_ENABLED), charged: false } };
  }

  if (parts[1] === 'public' && parts[2] === 'prepaid' && method === 'GET' && parts.length === 3) {
    const catalog = prepaidCatalog(input.search.get('school') || '', await infoFor(input.search.get('school')));
    const enabled = on(env.PUBLIC_SHOP_ENABLED);
    return { status: 200, body: { ...catalog, enabled, disabled: !enabled, checkout: enabled } };
  }

  if ((parts[2] === 'shop' || parts[2] === 'prepaid') && parts[3] === 'checkout' && method === 'POST') {
    const kind = parts[2] === 'shop' ? 'shop' : 'prepaid';
    const quote = quoteCheckout(kind, input.body);
    const enabled = on(env.PUBLIC_SHOP_ENABLED);
    if (!enabled) {
      return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, submitted: false, sandbox: true, quote } };
    }
    if (!pool) throw new CrmError(503, 'database_unavailable', 'Checkout is not available.');
    await guardedWrite(env, pool, ip, 'shop-checkout', input.body);
    const opaqueData = opaqueOf(input.body);
    const inserted = await pool.query(
      `insert into website_checkout_intents (kind, location_id, sku, amount_cents, email, charged, sandbox)
       values ($1,$2,$3,$4,$5,false,true) returning id`,
      [quote.kind, quote.locationId, quote.sku, quote.amountCents, quote.email],
    );
    const intentId = String(inserted.rows[0]?.id || '');
    const gateway = await submitSandbox({ env, quote, opaqueData, fetchImpl: input.fetchImpl || fetch });
    if (gateway.approved && gateway.transactionId) {
      await pool.query(
        `update website_checkout_intents set charged = true, transaction_id = $2 where id = $1::uuid and sandbox = true`,
        [intentId, gateway.transactionId],
      );
    }
    return {
      status: gateway.approved ? 201 : 200,
      body: {
        enabled: true,
        disabled: false,
        persisted: true,
        intentId,
        charged: gateway.approved,
        submitted: gateway.submitted,
        sandbox: true,
        transactionId: gateway.transactionId,
        quote,
      },
    };
  }

  if (parts[2] === 'party-widgets' && method === 'GET') {
    return { status: 200, body: partyWidget(input.search.get('gym') || '', on(env.PUBLIC_PARTY_WIDGET_ENABLED)) };
  }

  if (parts[2] === 'sessions' && method === 'GET') {
    return { status: 200, body: sessionLink(parts[3] || '', on(env.PUBLIC_SESSION_LINKS_ENABLED)) };
  }

  if (parts[2] === 'contact' && method === 'POST') {
    rejectUnsafe(input.body);
    const locationId = schoolId(input.body.school ?? input.body.locationId);
    const name = noScheme(clean(input.body.name, 120), 'Name');
    const message = noScheme(clean(input.body.message, 2000), 'Message');
    const email = emailOf(input.body.email);
    if (!name) throw new CrmError(400, 'no_name', 'Enter your name.');
    if (!message) throw new CrmError(400, 'no_message', 'Enter a message.');
    const about = noScheme(clean(input.body.about, 80), 'About') || null;
    const enabled = on(env.PUBLIC_CONTACT_ENABLED);
    const echo = { locationId, name, email, about, source: 'member_contact' as const };
    if (!enabled) return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, contact: echo } };
    if (!pool) throw new CrmError(503, 'database_unavailable', 'The contact form is not available.');
    await guardedWrite(env, pool, ip, 'contact', input.body);
    const saved = await pool.query(
      `insert into website_contact_messages (location_id, guardian_name, email, message, about) values ($1,$2,$3,$4,$5) returning id`,
      [locationId, name, email, message, about],
    );
    return { status: 201, body: { enabled: true, persisted: true, charged: false, id: saved.rows[0]?.id, contact: echo } };
  }

  if (parts[2] === 'goninja' && parts[3] === 'login') {
    rejectUnsafe(input.body);
    const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
    if (mode !== 'sandbox' || env.AUTHORIZENET_LIVE === '1') {
      throw new CrmError(403, 'live_disabled', 'Go Ninja login stays in sandbox.');
    }
    const locationId = schoolId(input.body.school ?? input.search.get('school'));
    if (locationId !== 'goninjaW' && locationId !== 'goninjaV') {
      throw new CrmError(400, 'bad_location', 'Choose a Go Ninja school.');
    }
    const enabled = on(env.GONINJA_MEMBER_LOGIN_ENABLED);
    if (!enabled) {
      return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, sent: false, sandbox: true, locationId } };
    }
    const email = sandboxEmail(input.body.email);
    const secret = String(input.tokenSecret || '');
    if (parts[4] === 'otp') {
      return { status: 200, body: { enabled: true, sent: false, delivery: '0', sandbox: true, charged: false, email, locationId, previewCode: previewCode(email, secret) } };
    }
    if (!input.allowLocalTokens) throw new CrmError(403, 'sessions_disabled', 'This sandbox is not issuing session tokens.');
    const expected = previewCode(email, secret);
    const given = clean(input.body.code, 12).toUpperCase();
    if (!tokensEqual(given, expected)) throw new CrmError(401, 'bad_code', 'That code does not match.');
    const actor: Omit<Actor, 'exp'> = {
      role: 'guardian',
      email,
      locationIds: [locationId],
      familyIds: [],
      memberId: null,
      canFinance: false,
      platformRole: 'family',
    };
    const token = signToken(actor, secret, 60 * 60 * 8);
    return { status: 200, body: { enabled: true, token, role: 'guardian', email, locationId, sandbox: true, charged: false, sent: false } };
  }

  if (parts[2] === 'party-playbook') {
    return { status: 200, body: partyPlaybookRoster(input.search.get('school') || '', on(env.PARTY_PLAYBOOK_ROSTER_ENABLED)) };
  }

  if (parts[1] === 'integrations' && parts[2] === 'roster-feed') {
    const token = String(input.rosterToken || input.body.feedToken || '');
    requireRosterToken(env, token);
    const enabled = on(env.ROSTER_FEED_ENABLED);
    if (method === 'GET') {
      if (!enabled) return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, batches: [] } };
      const rows = pool
        ? (await pool.query(`select id, location_id, row_count, created_at from website_roster_batches order by created_at desc limit 5`)).rows
        : [];
      return { status: 200, body: { enabled: true, disabled: false, charged: false, batches: rows } };
    }
    const locationId = schoolId(input.body.school ?? input.body.locationId);
    const rows = parseRoster(input.body, locationId);
    const note = noScheme(clean(input.body.note, 500), 'Note') || null;
    if (!enabled) return { status: 200, body: { enabled: false, disabled: true, persisted: false, charged: false, accepted: rows.length, locationId } };
    if (!pool) throw new CrmError(503, 'database_unavailable', 'The roster feed is not available.');
    await guardedWrite(env, pool, ip, 'roster-feed', input.body);
    const batch = await pool.query(
      `insert into website_roster_batches (location_id, source, row_count, note) values ($1,'zapier',$2,$3) returning id`,
      [locationId, rows.length, note],
    );
    const batchId = String(batch.rows[0]?.id || '');
    for (const row of rows) {
      await pool.query(
        `insert into website_roster_rows (batch_id, location_id, first_name, last_name, joined_on, status) values ($1::uuid,$2,$3,$4,$5,$6)`,
        [batchId, locationId, row.firstName, row.lastName, row.joined || null, row.status],
      );
    }
    return { status: 201, body: { enabled: true, persisted: true, charged: false, batchId, accepted: rows.length, locationId } };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

export async function handleFinanceSnapshot(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor;
  env: WebsiteHandoffEnv;
  pool?: Sql | null;
}): Promise<HandoffResult> {
  const month = input.search.get('month') || chicagoToday().slice(0, 7);
  return financeSnapshot({
    actor: input.actor,
    month,
    enabled: on(input.env.FINANCE_SNAPSHOT_ENABLED),
    pool: input.pool,
    env: input.env,
  });
}

/** Exact replacements a follow-up website PR should make. Flags stay off until that cutover. */
export const WEBSITE_LINK_CHANGES = [
  {
    site: 'lvlupma.com',
    item: 'Public class schedule',
    flag: 'PUBLIC_SCHEDULE_ENABLED',
    from: [
      'https://lvlupwaunakee.gymdesk.com/schedule',
      'https://lvlupeastmadison.gymdesk.com/schedule',
      'https://lvlupverona.gymdesk.com/schedule',
      'https://lvlupdeforest.gymdesk.com/schedule',
    ],
    toPage: `${PREVIEW_HOST}/schedule.html?school={waunakee|eastmad|verona|deforest}`,
    toApi: 'GET /api/crm-public/v1/public/schedule?school={school}',
  },
  {
    site: 'lvlupma.com',
    item: 'Shop',
    flag: 'PUBLIC_SHOP_ENABLED',
    from: ['https://{school}.gymdesk.com/shop', 'https://{school}.gymdesk.com/product/{slug}/{id}'],
    toPage: `${PREVIEW_HOST}/shop.html?school={school}&product={slug}`,
    toApi: 'GET /api/crm-public/v1/public/shop?school={school}',
  },
  {
    site: 'lvlupma.com',
    item: 'Prepaid passes',
    flag: 'PUBLIC_SHOP_ENABLED',
    from: PREPAID_OFFERS.map(row => row.gymdeskUrl),
    toPage: `${PREVIEW_HOST}/prepaid.html?school={school}&product={productId}`,
    toApi: 'GET /api/crm-public/v1/public/prepaid?school={school} and POST /api/crm-public/v1/public/prepaid/checkout',
  },
  {
    site: 'lvlupma.com',
    item: 'Members-page party widgets',
    flag: 'PUBLIC_PARTY_WIDGET_ENABLED',
    from: ['GymDesk widget gym D8gKq on members.html', 'GymDesk widget gym leQdd on members.html'],
    toPage: `${PREVIEW_HOST}/party-widget.html?gym={D8gKq|leQdd}`,
    toApi: 'GET /api/crm-public/v1/public/party-widgets?gym=D8gKq',
  },
  {
    site: 'lvlupma.com',
    item: 'Session event links',
    flag: 'PUBLIC_SESSION_LINKS_ENABLED',
    from: SESSION_LINKS.map(row => row.gymdeskUrl),
    toPage: 'https://lvlupma.com/events/{slug}?school={school}',
    toApi: 'GET /api/crm-public/v1/public/sessions/{sessionId}',
  },
  {
    site: 'lvlupma.com',
    item: 'Member contact form',
    flag: 'PUBLIC_CONTACT_ENABLED',
    from: ['https://app.gymdesk.com/contact/form'],
    toPage: `${PREVIEW_HOST}/contact.html?school={school}`,
    toApi: 'POST /api/crm-public/v1/public/contact',
  },
  {
    site: 'lvlupma.com',
    item: 'Roster import and Zapier feed',
    flag: 'ROSTER_FEED_ENABLED',
    from: ['/api/roster-import', 'roster upsert', 'roster-sync-worker', 'sync-roster.py', 'instructor Zapier notes'],
    toPage: `${PREVIEW_HOST}/roster-feed.html`,
    toApi: 'POST /api/crm/v1/integrations/roster-feed with header x-roster-feed-token',
  },
  {
    site: 'staff.lvlupma.com',
    item: 'Finance snapshot',
    flag: 'FINANCE_SNAPSHOT_ENABLED',
    from: ['finance/gymdesk', 'finance/plannerBaseline'],
    toPage: `${PREVIEW_HOST}/finance-snapshot.html`,
    toApi: 'GET /v1/finance/snapshot?month=YYYY-MM',
  },
  {
    site: 'goninja.net',
    item: 'Member login',
    flag: 'GONINJA_MEMBER_LOGIN_ENABLED',
    from: ['GymDesk member sign-in inside the booking widget'],
    toPage: `${PREVIEW_HOST}/goninja-login.html?school={goninjaW|goninjaV}`,
    toApi: 'POST /api/crm/v1/public/goninja/login/otp and POST /api/crm/v1/public/goninja/login/session',
  },
  {
    site: 'goninja.net',
    item: 'Printed schedules',
    flag: 'PUBLIC_PRINT_SCHEDULE_ENABLED',
    from: ['https://goninjawaunakee.gymdesk.com/schedule', 'https://goninjaverona.gymdesk.com/schedule'],
    toPage: `${PREVIEW_HOST}/schedule-print.html?school={goninjaW|goninjaV}`,
    toApi: 'GET /api/crm/v1/public/schedule/print?school={school}',
  },
  {
    site: 'goninja.net',
    item: 'Party playbook roster line',
    flag: 'PARTY_PLAYBOOK_ROSTER_ENABLED',
    from: ['Pull up Party Roster on Gymdesk.'],
    toPage: `${PREVIEW_HOST}/party-playbook.html?school={goninjaW|goninjaV}`,
    toApi: 'GET /api/crm/v1/public/party-playbook/roster?school={school}',
  },
] as const;
