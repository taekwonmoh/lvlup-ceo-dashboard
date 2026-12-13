import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listMemberSiteEvents, publicEventListEnabled } from '../src/events-public.ts';
import type { SqlPool } from '../src/query.ts';

test('the members-site event list stays empty until the flag is on', async () => {
  assert.equal(publicEventListEnabled(undefined), false);
  assert.equal(publicEventListEnabled({ EVENTS_PUBLIC_LIST_ENABLED: '0' }), false);
  let queried = false;
  const pool = {
    query: async () => {
      queried = true;
      return { rows: [], rowCount: 0 };
    },
  } as unknown as SqlPool;
  const off = await listMemberSiteEvents(pool, { EVENTS_PUBLIC_LIST_ENABLED: '0' });
  assert.equal((off.body as { enabled: boolean }).enabled, false);
  assert.deepEqual((off.body as { events: unknown[] }).events, []);
  assert.equal(queried, false);

  const on = await listMemberSiteEvents({
    query: async () => ({
      rows: [{
        id: 'evt-1', slug: 'winter-camp', name: 'Winter camp', brand: 'lvlup',
        location_id: 'waunakee', event_type: 'camp', starts_on: '2027-01-04', ends_on: null,
      }],
      rowCount: 1,
    }),
  } as unknown as SqlPool, { EVENTS_PUBLIC_LIST_ENABLED: '1' });
  const body = on.body as { enabled: boolean; source: string; events: Array<{ publicUrl: string; locationId: string }> };
  assert.equal(body.enabled, true);
  assert.equal(body.source, 'crm');
  assert.equal(body.events[0].locationId, 'waunakee');
  assert.equal(body.events[0].publicUrl, 'https://lvlupma.com/events/winter-camp');
});
