/**
 * The mail service's "spam", "opened" and "clicked" events belong to the newsletter studio.
 * While the studio switch is off they change nothing, as before the studio existed.
 * No database and no network: the queries are recorded by a stand-in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleEmailInbound } from '../src/email-inbound.ts';

const SECRET = 'whsec_' + Buffer.from('test-secret').toString('base64');
const NOW = Date.UTC(2026, 11, 27, 18, 0, 0);

function stand(studioOn: boolean) {
  const asked: string[] = [];
  const pool = {
    query: async (sql: string) => {
      asked.push(sql.replace(/\s+/g, ' ').trim());
      if (/from crm_feature_flags/.test(sql)) return { rows: [{ enabled: studioOn }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { pool, asked };
}

async function event(type: string, studioOn: boolean, env: Record<string, string> = {}) {
  const rawBody = JSON.stringify({ type, data: { email_id: 'em_1', to: ['Pat Example <pat@example.test>'], subject: 'Your receipt', bounce: { type: 'Permanent' } } });
  const timestamp = String(Math.floor(NOW / 1000));
  const signature = 'v1,' + createHmac('sha256', Buffer.from('test-secret')).update(`msg_1.${timestamp}.${rawBody}`).digest('base64');
  const { pool, asked } = stand(studioOn);
  const res = await handleEmailInbound({
    rawBody, headers: { id: 'msg_1', timestamp, signature },
    env: { RESEND_WEBHOOK_SECRET: SECRET, INBOUND_EMAIL_DOMAIN: 'reply.example.test', ...env }, pool: pool as never, now: NOW,
    fetch: (async () => { throw new Error('no network in this test'); }) as unknown as typeof fetch,
  });
  return { res, asked };
}

const writes = (asked: string[]) => asked.filter(sql => /^(insert|update|delete)/i.test(sql));

test('with the newsletter studio off, a spam press, an open and a click change nothing, as before', async () => {
  for (const type of ['email.complained', 'email.opened', 'email.clicked']) {
    const { res, asked } = await event(type, false);
    assert.deepEqual([res.status, res.body], [200, { received: false }], type + ' is an ignored event, as on the Worker before this release');
    assert.deepEqual(writes(asked), [], type + ' writes nothing: no address is held back');
    const noDomain = await event(type, false, { INBOUND_EMAIL_DOMAIN: '' });
    assert.equal(noDomain.res.status, 404, type + ' without incoming mail set up answers as before');
    assert.deepEqual(writes(noDomain.asked), []);
  }
});

test('with the newsletter studio on, a spam press holds the address back and the studio notes it', async () => {
  const { res, asked } = await event('email.complained', true);
  assert.deepEqual([res.status, res.body], [200, { received: true }]);
  assert.equal(writes(asked).some(sql => /message_suppressions/.test(sql)), true);
  assert.equal(writes(asked).some(sql => /newsletter_studio_recipients/.test(sql)), true);
  const opened = await event('email.opened', true);
  assert.deepEqual([opened.res.status, writes(opened.asked).some(sql => /message_suppressions/.test(sql))], [200, false]);
});

test('a bounce is recorded whatever the studio switch says', async () => {
  for (const on of [false, true]) {
    const { res, asked } = await event('email.bounced', on);
    assert.deepEqual([res.status, res.body], [200, { received: true }]);
    assert.equal(writes(asked).some(sql => /message_suppressions/.test(sql)), true);
  }
});
