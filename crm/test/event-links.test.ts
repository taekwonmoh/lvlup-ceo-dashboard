import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signToken } from '../src/auth.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import {
  assignPublicLinks,
  bookPublicEvent,
  slugifyEvent,
  uniqueEventSlug,
} from '../src/event-links.ts';
import { sampleStudioEvents } from '../src/cross-brand-events.ts';

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = 'event-link-test-secret';

await import(new URL('../ui/rules.js', import.meta.url).href);
await import(new URL('../ui/qr.js', import.meta.url).href);

const rules = (globalThis as unknown as {
  CrmRules: {
    studioEvents: () => Array<{
      id: string;
      slug: string;
      publicUrl: string;
      date: string;
      brand: string;
      title: string;
      promoCode: string;
      waiverRequired: boolean;
      audience: string;
    }>;
    sortStaffEvents: <T extends { id: string; date: string }>(rows: T[]) => T[];
    memberPortalEvents: (today: string, brand: string, extras: unknown[]) => Array<{ id: string; date: string }>;
    slugifyEvent: (title: string, date: string) => string;
    quoteEventPrice: (event: { eventType: string; memberPriceCents: number; nonMemberPriceCents: number }, buyer: string, code: string) => { dueCents: number; error: string };
  };
}).CrmRules;

const qr = (globalThis as unknown as {
  CrmQr: { urlMatrix: (text: string) => number[][]; svgUrl: (text: string, label?: string) => string; matrix: (text: string) => number[][] };
}).CrmQr;

function flags(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    EVENT_PUBLIC_BOOKING_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
    ...extra,
  };
}

async function call(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
    method: init.method || 'GET',
    headers: {
      ...(init.token ? { authorization: 'Bearer ' + init.token } : {}),
      'content-type': 'application/json',
    },
    body: init.body == null ? undefined : JSON.stringify(init.body),
  }), flags(), undefined, { pool: null });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {}, text };
}

test('slugs come from the title and date and collisions gain a suffix', () => {
  assert.equal(slugifyEvent("Parents' Night Out", '2026-12-04'), 'parents-night-out-2026-12-04');
  assert.equal(rules.slugifyEvent("Parents' Night Out", '2026-12-04'), 'parents-night-out-2026-12-04');
  const taken = new Map<string, string>([['parents-night-out-2026-12-04', 'other']]);
  assert.equal(uniqueEventSlug('parents-night-out-2026-12-04', taken, 'mine'), 'parents-night-out-2026-12-04-2');
  const linked = assignPublicLinks([
    { id: 'a', title: 'Open mat', date: '2026-12-20', brand: 'lvlup', slug: 'open-mat-2026-12-20' },
    { id: 'b', title: 'Open mat', date: '2026-12-20', brand: 'lvlup', slug: 'open-mat-2026-12-20' },
  ]);
  assert.equal(linked[1].slug, 'open-mat-2026-12-20-2');
  assert.equal(linked[1].publicUrl, 'https://lvlupma.com/events/open-mat-2026-12-20-2');
});

test('sample events sort by date and link to a page that exists', () => {
  const api = sampleStudioEvents();
  const ui = rules.studioEvents();
  assert.deepEqual(ui.map(row => row.id), api.map(row => row.id));
  for (const row of api) {
    const match = ui.find(item => item.id === row.id);
    assert.equal(match?.slug, row.slug);
    assert.equal(match?.publicUrl, row.publicUrl);
  }
  const night = api.find(row => row.id === 'parents-night');
  const camp = api.find(row => row.id === 'gnw-summer-camp');
  assert.equal(night?.publicUrl, 'https://lvlupma.com/events/parents-night-out-2026-12-04');
  assert.equal(camp?.publicUrl, 'https://lvlupma.com/events/summer-camp-2027-06-14');
  assert.equal(camp?.promoCode, 'CAMP10');
  assert.equal(night?.waiverRequired, true);
  const sorted = rules.sortStaffEvents(ui);
  assert.ok(sorted.findIndex(row => row.id === 'parents-night') < sorted.findIndex(row => row.id === 'gnw-summer-camp'));
  const member = rules.memberPortalEvents('2026-12-01', 'lvlup', []);
  assert.ok(member.findIndex(row => row.id === 'parents-night') < member.findIndex(row => row.id === 'gnw-summer-camp'));
});

test('public booking is a dry run with the sandbox payment path', async () => {
  const page = await call('/v1/public/events/parents-night-out-2026-12-04?on=2026-12-01');
  assert.equal(page.status, 200);
  assert.equal(page.json.enabled, false);
  assert.equal(page.json.charges, false);
  assert.equal(page.json.persisted, false);
  assert.equal(page.json.event.priceLabel, '$35.00');
  assert.equal(page.json.event.schoolName, 'East Madison');
  assert.equal(page.json.event.spotsLeft, 11);
  assert.equal(page.text.includes('tel:'), false);

  const missingPay = await call('/v1/public/events/parents-night-out-2026-12-04/book', {
    method: 'POST',
    body: {
      on: '2026-12-01',
      guardianName: 'Jordan Sample',
      childName: 'Parker Sample',
      childAge: '8',
      email: 'jordan.sample@example.test',
      waiverAccepted: true,
    },
  });
  assert.equal(missingPay.status, 400);
  assert.equal(missingPay.json.error.code, 'payment_required');

  const booked = await call('/v1/public/events/parents-night-out-2026-12-04/book', {
    method: 'POST',
    body: {
      on: '2026-12-01',
      guardianName: 'Jordan Sample',
      childName: 'Parker Sample',
      childAge: '8',
      email: 'jordan.sample@example.test',
      waiverAccepted: true,
      opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'sandbox-preview-token' },
    },
  });
  assert.equal(booked.status, 200);
  assert.equal(booked.json.booking.status, 'registered');
  assert.equal(booked.json.charged, false);
  assert.equal(booked.json.submitted, false);
  assert.equal(booked.json.persisted, false);
  assert.equal(booked.json.enabled, false);
  assert.match(booked.json.booking.calendar, /BEGIN:VCALENDAR/);
  assert.equal(booked.text.includes('4111'), false);

  const camp = await call('/v1/public/events/summer-camp-2027-06-14/quote', {
    method: 'POST',
    body: { on: '2026-12-01', promoCode: 'CAMP10', buyer: 'new_customer' },
  });
  assert.equal(camp.status, 200);
  assert.equal(camp.json.quote.dueCents, 16110);
  assert.equal(camp.json.charges, false);
  const uiCamp = rules.studioEvents().find(row => row.id === 'gnw-summer-camp');
  assert.ok(uiCamp);
  assert.equal(rules.quoteEventPrice(uiCamp as never, 'new_customer', 'CAMP10').dueCents, 16110);

  const card = await call('/v1/public/events/parents-night-out-2026-12-04/book', {
    method: 'POST',
    body: {
      on: '2026-12-01',
      guardianName: 'Jordan Sample',
      childName: 'Parker Sample',
      childAge: '8',
      email: 'jordan.sample@example.test',
      waiverAccepted: true,
      cardNumber: '4111111111111111',
    },
  });
  assert.equal(card.status, 400);
  assert.equal(card.json.error.code, 'card_not_accepted');
});

test('a full members-only event waitlists a matching member and refuses a guest', async () => {
  const guest = await call('/v1/public/events/open-mat-2026-12-20/book', {
    method: 'POST',
    body: {
      on: '2026-12-01',
      guardianName: 'Jordan Sample',
      childName: 'Parker Sample',
      childAge: '8',
      email: 'jordan.sample@example.test',
    },
  });
  assert.equal(guest.status, 403);
  assert.equal(guest.json.error.code, 'members_only');

  const member = await call('/v1/public/events/open-mat-2026-12-20/book', {
    method: 'POST',
    body: { on: '2026-12-01', memberId: 'riley' },
  });
  assert.equal(member.status, 200);
  assert.equal(member.json.booking.status, 'waitlisted');
  assert.equal(member.json.booking.priceLabel, 'Included');
  assert.equal(member.json.charged, false);
  assert.equal(member.json.booking.childName, 'Riley Sample');

  const other = await call('/v1/public/events/open-mat-2026-12-20/book', {
    method: 'POST',
    body: { on: '2026-12-01', memberId: 'avery' },
  });
  assert.equal(other.status, 403);
  assert.equal(other.json.error.code, 'not_eligible');
});

test('staff registrations stay sample data and the Today banner opens the event', async () => {
  const staff = signToken({
    role: 'staff', email: 'staff@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false,
  }, SECRET);
  const roster = await call('/v1/events/parents-night/registrations', { token: staff });
  assert.equal(roster.status, 200);
  assert.equal(roster.json.sample, true);
  assert.equal(roster.json.registered, 7);
  assert.equal(roster.json.registrations.length, 7);
  assert.equal(roster.json.charges, false);
  assert.equal(roster.text.includes('@'), false);

  const health = await call('/v1/health');
  assert.equal(health.json.eventBookingFlag, '0');
  assert.equal(health.json.charges, false);

  const source = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const jump = source.slice(source.indexOf("if (act === 'event-jump')"), source.indexOf("if (act === 'event-close')"));
  assert.equal(jump.includes("ui.tab = 'schedule'"), false);
  assert.match(jump, /eventFocus/);
  assert.match(source, /Copy link/);
  assert.match(source, /svgUrl/);
  const member = readFileSync(join(root, '../ui/member.js'), 'utf8');
  assert.match(member, /event-share/);
  assert.match(readFileSync(join(root, '../preview/event.html'), 'utf8'), /slug/);
});

test('an event link QR is drawn locally and scans', () => {
  const url = 'https://lvlupma.com/events/parents-night-out-2026-12-04';
  const modules = qr.urlMatrix(url);
  assert.equal(modules.length, 37);
  const svg = qr.svgUrl(url, 'Parents Night Out');
  assert.equal(svg.includes('<svg'), true);
  assert.equal(svg.includes(url), false);
  const quiet = 4;
  const scale = 6;
  const size = (modules.length + quiet * 2) * scale;
  const rows: string[] = [];
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < size; x++) {
      const mx = Math.floor(x / scale) - quiet;
      const my = Math.floor(y / scale) - quiet;
      const dark = mx >= 0 && my >= 0 && mx < modules.length && my < modules.length && modules[my][mx];
      row += dark ? '0 0 0 ' : '255 255 255 ';
    }
    rows.push(row.trim());
  }
  const file = '/tmp/lvlup-event-qr.ppm';
  writeFileSync(file, 'P3\n' + size + ' ' + size + '\n255\n' + rows.join('\n') + '\n');
  let decoded = '';
  try {
    decoded = execFileSync('zbarimg', ['--quiet', '--raw', file], { encoding: 'utf8' }).trim();
  } catch (err) {
    const stdout = (err as { stdout?: string }).stdout || '';
    decoded = String(stdout).trim();
    if (!decoded) throw err;
  }
  assert.equal(decoded, url);
});

test('bookPublicEvent rejects a phone field', () => {
  const event = sampleStudioEvents().find(row => row.id === 'belt-test');
  assert.ok(event);
  assert.throws(() => bookPublicEvent(event, { memberId: 'riley', phone: '555' }, '2026-12-01'), /phone/i);
});
