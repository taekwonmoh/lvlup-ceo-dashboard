/**
 * Texting the enrollment link, and converting the picked lead.
 * Fictional numbers only. Responses and the message log do not keep the full number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { signToken, type Actor } from '../src/auth.ts';
import { CrmError } from '../src/errors.ts';
import {
  enrollFromLead,
  enrollLinkText,
  issueEnrollLink,
  publicEnrollComplete,
  publicEnrollPrefill,
  readEnrollToken,
  resetEnrollTextRate,
  textEnrollLink,
} from '../src/enroll-desk.ts';
import { memoryOutboundLog } from '../src/outbound-log.ts';
import type { SmsMessage } from '../src/sms-send.ts';
import type { SqlPool } from '../src/query.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const SECRET = 'enroll-text-test-secret';
const LEAD_ID = '00000000-0000-4000-9000-0000000000c1';
const OTHER_LEAD = '00000000-0000-4000-9000-0000000000c2';
const LINK = 'https://staff.lvlupma.com/crm/preview/enroll.html#d=1';
const ORIGINAL = '+15555550199';
const REDIRECT = '+15555550100';
const NOON = new Date('2026-12-09T18:00:00.000Z');

function staff(extra: Partial<Actor> = {}): Actor {
  return {
    role: 'staff',
    email: 'ada@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...extra,
  };
}

function env(extra: Partial<CrmWorkerEnv> = {}): CrmWorkerEnv {
  return {
    AUTHORIZENET_MODE: 'sandbox',
    BILLING_CHARGES_ENABLED: '0',
    CRM_ALLOW_LOCAL_TOKENS: '1',
    CRM_TOKEN_SECRET: SECRET,
    SMS_DELIVERY_ENABLED: '0',
    OUTBOUND_MODE: 'test',
    MEMBERS_PIPELINE_WRITE_ENABLED: '0',
    ...extra,
  };
}

test('copy names the brand and does not include a contact scheme', () => {
  assert.equal(
    enrollLinkText('waunakee', LINK),
    'LVLUP Martial Arts: here\'s your link to finish signing up: ' + LINK,
  );
  assert.match(enrollLinkText('goninjaW', LINK), /^Go Ninja: here's your link/);
});

test('GET and POST enroll text route: auth, school scope, flag off, and redirect', async () => {
  resetEnrollTextRate();
  const texts: SmsMessage[] = [];
  const log = memoryOutboundLog();
  const seen: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      seen.push({ sql, params: params || [] });
      if (sql.includes('message_suppressions')) return { rows: [], rowCount: 0 };
      if (sql.includes('from leads where id')) {
        const id = params && params[0];
        if (id === OTHER_LEAD) {
          return { rows: [{ id, location_id: 'verona', phone: ORIGINAL, pipeline_status: 'new' }], rowCount: 1 };
        }
        return { rows: [{ id, location_id: 'waunakee', phone: ORIGINAL, pipeline_status: 'new' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => { throw new Error('connect unused'); },
  } as unknown as pg.Pool;

  const base = env();
  const denied = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/text-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ locationId: 'waunakee', url: LINK, to: ORIGINAL }),
  }), base, undefined, { pool });
  assert.equal(denied.status, 401);

  const guardian = signToken(staff({ role: 'guardian', email: 'parent@example.test' }), SECRET);
  const forbidden = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/text-link', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + guardian, 'content-type': 'application/json' },
    body: JSON.stringify({ locationId: 'waunakee', url: LINK, to: ORIGINAL }),
  }), base, undefined, { pool });
  assert.equal(forbidden.status, 403);

  const token = signToken(staff(), SECRET);
  const scoped = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/text-link', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ locationId: 'verona', url: LINK, to: ORIGINAL }),
  }), base, undefined, { pool });
  assert.equal(scoped.status, 404);

  const otherLead = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/text-link', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ locationId: 'waunakee', url: LINK, to: ORIGINAL, leadId: OTHER_LEAD }),
  }), base, undefined, { pool });
  assert.equal(otherLead.status, 404);

  const off = await handleWorkerRequest(new Request('https://crm.test/v1/enroll/text-link', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ locationId: 'waunakee', url: LINK, to: ORIGINAL }),
  }), base, undefined, { pool });
  assert.equal(off.status, 200);
  const offBody = await off.json() as { disabled: boolean; sent: boolean; status: string };
  assert.equal(offBody.disabled, true);
  assert.equal(offBody.sent, false);
  assert.equal(offBody.status, 'disabled');
  assert.equal(JSON.stringify(offBody).includes(ORIGINAL), false);

  resetEnrollTextRate();
  const redirected = await textEnrollLink(pool, staff({ email: 'redirect@example.test', locationIds: ['goninjaW'] }), {
    locationId: 'goninjaW',
    url: LINK,
    to: ORIGINAL,
  }, env({
    SMS_DELIVERY_ENABLED: '1',
    OUTBOUND_MODE: 'redirect',
    OUTBOUND_REDIRECT_PHONE: REDIRECT,
    OUTBOUND_ALLOWED_RECIPIENTS: REDIRECT,
    TWILIO_MESSAGING_SERVICE_SID: 'MG_shared_test',
  }), {
    now: NOON,
    log,
    smsSender: async (msg) => {
      texts.push(msg);
      return { providerMessageId: 'SM_test' };
    },
  });
  assert.equal(redirected.body.sent, true);
  assert.equal(redirected.body.disabled, false);
  assert.equal(texts.length, 1);
  assert.equal(texts[0].to, REDIRECT);
  assert.match(texts[0].body, /\[TEST for \*\*\*-0199\] Go Ninja: here's your link to finish signing up:/);
  assert.equal(JSON.stringify(redirected.body).includes(ORIGINAL), false);
  assert.equal(JSON.stringify(redirected.body).includes(REDIRECT), false);
  const row = log.rows.find(item => item.kind === 'automation' && item.channel === 'sms');
  assert.ok(row);
  assert.equal(row.originalMasked, '***-0199');
  assert.equal(row.payload, null);
  assert.equal(String(row.preview || '').includes(ORIGINAL), false);
  assert.equal(JSON.stringify(log.rows).includes(ORIGINAL), false);
});

test('five texts a minute are allowed and the sixth is refused', async () => {
  resetEnrollTextRate();
  const who = staff({ email: 'rate@example.test' });
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('message_suppressions')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    },
  };
  for (let i = 0; i < 5; i++) {
    const res = await textEnrollLink(pool, who, { locationId: 'waunakee', url: LINK, to: ORIGINAL }, env(), {
      now: new Date(NOON.getTime() + i * 1000),
    });
    assert.equal(res.body.disabled, true);
  }
  await assert.rejects(
    () => textEnrollLink(pool, who, { locationId: 'waunakee', url: LINK, to: ORIGINAL }, env(), {
      now: new Date(NOON.getTime() + 5000),
    }),
    (err: unknown) => err instanceof CrmError && err.status === 429,
  );
});

test('a handoff token carries the lead id and not the contact fields', async () => {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('email, phone')) {
        return {
          rows: [{
            id: LEAD_ID,
            location_id: 'waunakee',
            guardian_name: 'Jordan Cole',
            first_name: 'Avery',
            last_name: 'Cole',
            child_name: 'Avery Cole',
            email: 'jordan@example.test',
            phone: ORIGINAL,
          }],
          rowCount: 1,
        };
      }
      return { rows: [{ id: LEAD_ID, location_id: 'waunakee', pipeline_status: 'trial_attended' }], rowCount: 1 };
    },
  };
  const issued = await issueEnrollLink(pool, staff(), {
    leadId: LEAD_ID, path: 'new', school: 'waunakee', plan: 'standard', start: '2026-12-20', family: 'Cole',
  }, SECRET);
  const token = issued.body.token || '';
  assert.equal(token.includes(ORIGINAL), false);
  assert.equal(token.toLowerCase().includes('jordan@'), false);
  const claims = readEnrollToken(token, SECRET);
  assert.equal(claims.leadId, LEAD_ID);
  assert.equal('phone' in claims, false);
  assert.equal('email' in claims, false);

  const prefill = await publicEnrollPrefill(pool, token, SECRET);
  assert.equal(prefill.body.child, 'Avery Cole');
  assert.equal(prefill.body.parent, 'Jordan Cole');
  assert.equal(prefill.body.email, 'jordan@example.test');
  assert.equal(prefill.body.phone, ORIGINAL);

  const outside = await issueEnrollLink(pool, staff(), {
    leadId: LEAD_ID, path: 'new', school: 'verona', family: 'Cole',
  }, SECRET).catch((err: unknown) => err);
  assert.ok(outside instanceof CrmError && outside.status === 404);
});

type Row = Record<string, unknown>;

function leadMock(seed: Row[]) {
  const leads = seed.map(row => ({ ...row }));
  const members: Row[] = [];
  const seen: string[] = [];
  let seq = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };
    if (q.includes('from leads where id')) {
      const row = leads.find(item => item.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith("update leads set pipeline_status = 'trial_booked'")) {
      const row = leads.find(item => item.id === params[0]);
      if (row) {
        row.pipeline_status = 'trial_booked';
        row.trial_on = params[1];
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('select id from guardians where email')) return { rows: [], rowCount: 0 };
    if (q.startsWith('insert into guardians')) return { rows: [{ id: 'g1' }], rowCount: 1 };
    if (q.startsWith('insert into families')) return { rows: [{ id: 'f1' }], rowCount: 1 };
    if (q.startsWith('insert into guardian_families')) return { rows: [], rowCount: 1 };
    if (q.startsWith('insert into members')) {
      const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
      members.push({ id, location_id: params[1], first_name: params[2], last_name: params[3] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (q.startsWith("update leads set pipeline_status = 'converted'")) {
      const row = leads.find(item => item.id === params[0]);
      if (row) {
        row.pipeline_status = 'converted';
        row.converted_member_id = params[1];
      }
      return { rows: [], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, leads, members, seen };
}

test('new membership converts the existing lead and the flag still blocks writes', async () => {
  const off = leadMock([{
    id: LEAD_ID, location_id: 'waunakee', pipeline_status: 'new',
    guardian_name: 'Jordan Cole', first_name: 'Avery', last_name: 'Cole', child_name: 'Avery Cole',
    email: 'jordan@example.test', converted_member_id: null,
  }]);
  const blocked = await enrollFromLead(off.pool, staff(), { leadId: LEAD_ID, path: 'new', trialOn: '2026-12-20' }, {
    MEMBERS_PIPELINE_WRITE_ENABLED: '0',
  });
  assert.equal(blocked.status, 503);
  assert.equal(off.seen.length, 0);
  assert.equal(off.leads[0].pipeline_status, 'new');

  const on = leadMock([{
    id: LEAD_ID, location_id: 'waunakee', pipeline_status: 'new',
    guardian_name: 'Jordan Cole', first_name: 'Avery', last_name: 'Cole', child_name: 'Avery Cole',
    email: 'jordan@example.test', converted_member_id: null,
  }]);
  const converted = await enrollFromLead(on.pool, staff(), { leadId: LEAD_ID, path: 'new', trialOn: '2026-12-20' }, {
    MEMBERS_PIPELINE_WRITE_ENABLED: '1',
  });
  assert.equal(converted.status, 201);
  assert.equal(on.leads[0].pipeline_status, 'converted');
  assert.equal(on.members.length, 1);
  const again = await enrollFromLead(on.pool, staff(), { leadId: LEAD_ID, path: 'new' }, {
    MEMBERS_PIPELINE_WRITE_ENABLED: '1',
  });
  assert.equal(again.status, 200);
  assert.equal(on.members.length, 1);

  const other = leadMock([{
    id: LEAD_ID, location_id: 'verona', pipeline_status: 'new',
    guardian_name: 'Lee Jones', first_name: 'Sam', last_name: 'Jones', child_name: 'Sam Jones',
    email: 'lee@example.test', converted_member_id: null,
  }]);
  await assert.rejects(
    () => enrollFromLead(other.pool, staff(), { leadId: LEAD_ID, path: 'new' }, { MEMBERS_PIPELINE_WRITE_ENABLED: '1' }),
    (err: unknown) => err instanceof CrmError && err.status === 404,
  );
  assert.equal(other.members.length, 0);
});

test('the family page complete call uses the same flag', async () => {
  const mock = leadMock([{
    id: LEAD_ID, location_id: 'waunakee', pipeline_status: 'trial_attended',
    guardian_name: 'Jordan Cole', first_name: 'Avery', last_name: 'Cole', child_name: 'Avery Cole',
    email: 'jordan@example.test', converted_member_id: null,
  }]);
  const issued = await issueEnrollLink(mock.pool, staff(), {
    leadId: LEAD_ID, path: 'new', school: 'waunakee', start: '2026-12-20', family: 'Cole',
  }, SECRET);
  const held = await publicEnrollComplete(mock.pool, { token: issued.body.token }, { MEMBERS_PIPELINE_WRITE_ENABLED: '0' }, SECRET);
  assert.equal(held.status, 503);
  assert.equal(mock.members.length, 0);
  const done = await publicEnrollComplete(mock.pool, { token: issued.body.token }, { MEMBERS_PIPELINE_WRITE_ENABLED: '1' }, SECRET);
  assert.equal(done.status, 201);
  assert.equal(mock.leads[0].pipeline_status, 'converted');
  assert.equal(mock.members.length, 1);
});
