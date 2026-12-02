import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

await import('../ui/compete.js');

const root = dirname(fileURLToPath(import.meta.url));

const C = (globalThis as typeof globalThis & {
  CrmCompete: {
    screen: (ctx: Record<string, unknown>) => string;
    entryCard: (who: Record<string, unknown>, esc?: (v: unknown) => string) => string;
    isAthleteDev: (who: Record<string, unknown>) => boolean;
    HANDBOOK_URL: string;
    ATA_HOME: string;
    ATA_STANDINGS: string;
  };
}).CrmCompete;

function esc(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

test('Compete carries the canonical handbook and ATA links', () => {
  const html = C.screen({ esc, who: { first: 'Riley', role: 'student', plan: 'ADP' }, tournaments: [] });
  // Competition Handbook link.
  assert.ok(C.HANDBOOK_URL.includes('canva.com/design/DAFmZ4gb4ec'));
  assert.match(html, /Competition Handbook/);
  assert.match(html, new RegExp(C.HANDBOOK_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // ATA home + standings.
  assert.equal(C.ATA_HOME, 'https://www.atamartialarts.com');
  assert.equal(C.ATA_STANDINGS, 'https://atamartialarts.com/events/tournament-standings/');
  assert.match(html, /atamartialarts\.com\/events\/tournament-standings/);
  // Points lookup instructions.
  assert.match(html, /Look up your ATA points/);
  assert.match(html, /Tournament Standings/);
  // Every outbound link opens safely in a new tab.
  const anchors = html.match(/<a class="compete-link"[^>]*>/g) || [];
  assert.ok(anchors.length >= 3);
  anchors.forEach((a) => {
    assert.match(a, /target="_blank"/);
    assert.match(a, /rel="noopener"/);
  });
});

test('Athlete Development is detected and drives the points framing', () => {
  assert.equal(C.isAthleteDev({ role: 'student', plan: 'ADP' }), true);
  assert.equal(C.isAthleteDev({ role: 'student', planId: 'legacy' }), true);
  assert.equal(C.isAthleteDev({ role: 'student', plan: 'Core' }), false);
  assert.equal(C.isAthleteDev({ role: 'parent', plan: 'ADP' }), false);

  const ad = C.screen({ esc, who: { first: 'Riley', role: 'student', plan: 'ADP' }, tournaments: [] });
  assert.match(ad, /earn points at every sanctioned tournament/);
  assert.equal(ad.includes('See Athlete Development'), false);

  const core = C.screen({ esc, who: { first: 'Riley', role: 'student', plan: 'Core' }, tournaments: [] });
  // Non-AD members get the pathway nudge instead.
  assert.match(core, /See Athlete Development/);
  assert.match(core, /Once you’re on the pathway/);
});

test('upcoming tournaments deep-link into the Events tab, with an empty state otherwise', () => {
  const empty = C.screen({ esc, who: { first: 'Riley', role: 'student' }, tournaments: [] });
  assert.match(empty, /No tournaments are posted/);

  const withTour = C.screen({
    esc,
    who: { first: 'Riley', role: 'student', plan: 'ADP' },
    tournaments: [{ id: 'tournament', title: 'Winter tournament', date: '2027-01-16', time: '08:00', locationId: 'eastmad' }],
    prettyDate: (d: string) => d,
    schoolName: (id: string) => (id === 'eastmad' ? 'LVLUP East Madison' : id),
  });
  assert.match(withTour, /Winter tournament/);
  assert.match(withTour, /data-act="event-open" data-id="tournament"/);
  assert.match(withTour, /LVLUP East Madison/);
});

test('the Progress entry card links to Compete', () => {
  const card = C.entryCard({ first: 'Riley', role: 'student', plan: 'ADP' }, esc);
  assert.match(card, /data-act="tab" data-tab="compete"/);
  assert.match(card, />Compete</);
});

test('member app wires Compete into the nav, dispatch, and Progress', () => {
  const js = readFileSync(join(root, '../ui/member.js'), 'utf8');
  assert.match(js, /\['compete', 'Compete'/); // in the More menu
  assert.match(js, /compete: 1/); // a valid tab
  assert.match(js, /window\.CrmCompete\.screen\(competeCtx\(who\)\)/);
  assert.match(js, /window\.CrmCompete\.entryCard\(who, esc\)/);
  const html = readFileSync(join(root, '../preview/member.html'), 'utf8');
  assert.match(html, /ui\/compete\.js/);
});
