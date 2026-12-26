/** The school a person picks stays picked: while the page is still opening, when an old answer is slow, and with a second tab open. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const picked = (html: string) => /<select id="school-scope">[\s\S]*?<option value="([^"]+)" selected>/.exec(html)?.[1];
const pick = (desk: ReturnType<typeof bootDesk>, school: string) => desk.click('school-pick', { 'data-id': school });

/** An answer that waits until the test lets it go. */
function held(reply: Reply) {
  let go = () => {};
  const answer = new Promise<Reply>((resolve) => { go = () => resolve(reply); });
  return { answer, go: () => go() };
}

test('a school picked while the page is still opening is not replaced by the saved one', async () => {
  const prefs = held(ok({ home_school: 'all' }));
  const saved: string[] = [];
  const desk = bootDesk('#today', (path, body, method) => {
    if (path === '/v1/me/prefs' && method === 'PATCH') { saved.push(body.home_school); return ok({ home_school: body.home_school }); }
    return path === '/v1/me/prefs' ? prefs.answer : full(path);
  });
  await desk.settle();
  assert.equal(picked(desk.html()), 'all');
  pick(desk, 'waunakee');
  await desk.settle();
  assert.equal(picked(desk.html()), 'waunakee');
  prefs.go();
  await desk.settle();
  assert.equal(picked(desk.html()), 'waunakee');
  assert.deepEqual(saved, ['waunakee']);
});

test('the saved school still opens when nobody picked one', async () => {
  const desk = bootDesk('#today', (path) => (path === '/v1/me/prefs' ? ok({ home_school: 'verona' }) : full(path)));
  await desk.settle();
  assert.equal(picked(desk.html()), 'verona');
});

test('a slow answer for all schools never replaces the picked school', async () => {
  const everywhere = held(ok({ ...(full('/v1/desk/today').body as object), revenueCents: 99999900, headcount: 987 }));
  const leads = held(ok({ leads: [{ id: 'far', first: 'Zed', last: 'Faraway', status: 'new', locationId: 'verona', source: 'website' }], total: 1 }));
  const pipeline = held(ok({ ...(full('/v1/members/pipeline').body as object), counts: { leads: 7654, trials: 0, active: 0, hold: 0, canceled: 0 } }));
  const desk = bootDesk('#today', (path, _body, _method, query) => {
    const here = query?.get('locationId') === 'waunakee';
    if (path === '/v1/desk/today') return here ? ok({ ...(full(path).body as object), revenueCents: 4567800, headcount: 321 }) : everywhere.answer;
    if (path === '/v1/desk/leads' && !here) return leads.answer;
    if (path === '/v1/members/pipeline' && !here) return pipeline.answer;
    return full(path);
  });
  await desk.settle();
  pick(desk, 'waunakee');
  await desk.settle();
  assert.match(desk.html(), /321/);
  const before = desk.html();
  everywhere.go();
  leads.go();
  pipeline.go();
  await desk.settle();
  assert.equal(picked(desk.html()), 'waunakee');
  assert.doesNotMatch(desk.html(), /987|999,999|Faraway/);
  assert.equal(desk.html(), before);
});

test('another tab on another school does not move this one', async () => {
  const desk = bootDesk('#today', full);
  await desk.settle();
  pick(desk, 'waunakee');
  await desk.settle();
  desk.otherTab((saved) => {
    const key = 'lvlupStaffSchoolScope';
    assert.equal(saved.getItem(key), 'waunakee');
    saved.setItem(key, 'verona');
  });
  await desk.settle();
  assert.equal(picked(desk.html()), 'waunakee');
});

test('going back to All Schools works too, and stays', async () => {
  const desk = bootDesk('#today', (path) => (path === '/v1/me/prefs' ? ok({ home_school: 'waunakee' }) : full(path)));
  await desk.settle();
  assert.equal(picked(desk.html()), 'waunakee');
  pick(desk, 'all');
  await desk.settle();
  assert.equal(picked(desk.html()), 'all');
});
