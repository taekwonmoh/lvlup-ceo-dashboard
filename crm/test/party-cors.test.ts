import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';

const env = { AUTHORIZENET_MODE: 'sandbox', BILLING_CHARGES_ENABLED: '0', PARTY_BOOKING_ENABLED: '1', FIREBASE_PROJECT_ID: 'lvlup-members-app' } as unknown as CrmWorkerEnv;
/** A database with nothing in it, so booking is off and no code is known. */
const empty = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { throw new Error('nothing here writes'); } } as any;
const send = (method: string, path: string, origin: string, body?: unknown) => handleWorkerRequest(new Request('https://crm.test' + path, {
  method, headers: { origin, 'content-type': 'application/json', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' }, body: body ? JSON.stringify(body) : undefined,
}), env, undefined, { pool: empty });
const allowed = (res: Response) => res.headers.get('access-control-allow-origin');
const PARTY = '/v1/public/party-booking';

test("Go Ninja's website can use the party paths from the browser", async () => {
  for (const origin of ['https://goninja.net', 'https://www.goninja.net', 'https://letsgoninja.com', 'https://www.letsgoninja.com']) {
    const before = await send('OPTIONS', `${PARTY}/pay`, origin);
    assert.ok(before.status < 300);
    assert.deepEqual([allowed(before), before.headers.get('access-control-allow-headers')], [origin, 'authorization, content-type']);
    assert.match(before.headers.get('access-control-allow-methods') || '', /GET, POST/);
    const times = await send('GET', `${PARTY}/open-times?locationId=goninjaW`, origin);
    assert.deepEqual([times.status, allowed(times), await times.json()], [200, origin, { on: false, locationId: 'goninjaW' }]);
    assert.match(times.headers.get('cache-control') || '', /no-store/);
    // An error has to be readable by the page too.
    const missing = await send('GET', `${PARTY}/party/${'0'.repeat(32)}`, origin);
    assert.deepEqual([missing.status, allowed(missing)], [404, origin]);
    const old = await send('POST', PARTY, origin, {});
    assert.deepEqual([old.status, allowed(old)], [410, null]);
  }
});

test('the camp paths are open to the same website, and to no other', async () => {
  const CAMP = '/v1/public/camp-booking', none = { summer_week: false, no_school_day: false, parent_night_out: false, movement_academy: false };
  for (const origin of ['https://goninja.net', 'https://www.goninja.net', 'https://letsgoninja.com', 'https://www.letsgoninja.com']) {
    const before = await send('OPTIONS', `${CAMP}/pay`, origin);
    assert.deepEqual([before.status < 300, allowed(before)], [true, origin]);
    const switches = await send('GET', `${CAMP}/switches`, origin);
    assert.deepEqual([switches.status, allowed(switches), await switches.json()], [200, origin, { programs: { goninjaW: none, goninjaV: none } }]);
    const missing = await send('GET', `${CAMP}/family/${'0'.repeat(64)}`, origin);
    assert.deepEqual([missing.status, allowed(missing)], [404, origin]);
  }
  for (const path of [`${CAMP}s/x`, '/v1/goninja/booking?locationId=goninjaW', `${CAMP}/../shop`]) assert.equal(allowed(await send('OPTIONS', path, 'https://goninja.net')), null, path);
  assert.equal(allowed(await send('GET', `${CAMP}/switches`, 'https://goninja.net.example.com')), null);
});

test('it can use nothing else, and no other website can use the party paths', async () => {
  for (const path of ['/v1/staff/me', '/v1/public/shop', '/v1/parties/board', '/v1/public/party-bookings/x', '/v1/public/party-booking/../shop']) {
    for (const method of ['OPTIONS', 'GET']) assert.equal(allowed(await send(method, path, 'https://goninja.net')), null, `${method} ${path}`);
  }
  for (const origin of ['http://goninja.net', 'https://goninja.net.example.com', 'https://evil-goninja.net', 'https://goninja.net:8443', 'null', 'https://shop.goninja.net', 'http://letsgoninja.com', 'https://letsgoninja.com.example.com', 'https://notletsgoninja.com']) {
    for (const [method, path] of [['OPTIONS', `${PARTY}/pay`], ['GET', `${PARTY}/open-times?locationId=goninjaW`]]) assert.equal(allowed(await send(method, path, origin)), null, `${origin} ${method}`);
  }
});

const MOVED = 'This page is out of date. Nothing was booked or charged. Email contact@letsgoninja.com.';
test('the paths that could book a party without payment do nothing and say so', async () => {
  for (const [method, path] of [['GET', PARTY], ['POST', PARTY], ['GET', `${PARTY}/slots`], ['POST', `${PARTY}/bookings`], ['POST', `${PARTY}/bookings/pty_x/complete`], ['POST', `${PARTY}/hold`], ['POST', `${PARTY}/open-times`],
    ['GET', `${PARTY}/bookings/pty_x/ics`], ['POST', `${PARTY}/flow/reserve`], ['GET', '/v1/public/goninja/slots'], ['POST', '/v1/public/goninja/bookings'], ['POST', '/v1/public/goninja/bookings/x/payment']]) {
    const res = await send(method, path, 'https://lvlupma.com', method === 'POST' ? { slotId: 'x', locationId: 'goninjaW' } : undefined);
    assert.deepEqual([res.status, (await res.json() as any).error], [410, { code: 'moved', message: MOVED }], `${method} ${path}`);
  }
});

test('the After School paths are open to the same website, and to no other', async () => {
  const PATH = '/v1/public/after-school';
  for (const origin of ['https://goninja.net', 'https://www.goninja.net', 'https://letsgoninja.com', 'https://www.letsgoninja.com']) {
    const before = await send('OPTIONS', `${PATH}/join`, origin);
    assert.deepEqual([before.status < 300, allowed(before)], [true, origin]);
    const status = await send('GET', `${PATH}/status`, origin);
    assert.deepEqual([status.status, allowed(status), await status.json()], [200, origin, { on: false }]);
    const press = await send('POST', `${PATH}/join`, origin, {});
    assert.deepEqual([press.status, allowed(press)], [403, origin]);
  }
  const stranger = await send('GET', `${PATH}/status`, 'https://goninja.net.example.test');
  assert.notEqual(allowed(stranger), 'https://goninja.net.example.test');
});
