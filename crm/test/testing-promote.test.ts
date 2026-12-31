/**
 * Belt-test promotion rules: ladders, Tiger mapping, midterms, degrees,
 * exceptions, and the review screen markup. Invented names only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  applyException,
  nextRankId,
  proposePromotion,
  tigerSessionFromEvent,
  tigerToTaekwondo,
} from '../src/testing-promote-rules.ts';
import { isTestingPromotionsPath } from '../src/testing-promote.ts';

const root = dirname(fileURLToPath(import.meta.url));

test('color ranks move to the next rank on the program ladder', () => {
  assert.equal(nextRankId('songahm.white'), 'songahm.orange');
  assert.equal(nextRankId('songahm.yellow'), 'songahm.camo_recommended');
  assert.equal(nextRankId('songahm.camo_recommended'), 'songahm.camo_decided');
  assert.equal(nextRankId('tiger.white'), 'tiger.ara');
  const white = proposePromotion({ canonicalId: 'songahm.white', tigerSession: false });
  assert.equal(white.proposedRankId, 'songahm.orange');
  assert.equal(white.testType, 'color');
  assert.equal(white.promotes, true);
});

test('Tiger to Taekwondo mapping uses the three color bands, including animal steps', () => {
  assert.equal(tigerToTaekwondo('tiger.white'), 'songahm.orange');
  assert.equal(tigerToTaekwondo('tiger.orange'), 'songahm.orange');
  assert.equal(tigerToTaekwondo('tiger.yellow'), 'songahm.orange');
  assert.equal(tigerToTaekwondo('tiger.ara'), 'songahm.orange');
  assert.equal(tigerToTaekwondo('tiger.camo'), 'songahm.yellow');
  assert.equal(tigerToTaekwondo('tiger.green'), 'songahm.yellow');
  assert.equal(tigerToTaekwondo('tiger.purple'), 'songahm.yellow');
  assert.equal(tigerToTaekwondo('tiger.blue'), 'songahm.camo_recommended');
  assert.equal(tigerToTaekwondo('tiger.brown'), 'songahm.camo_recommended');
  assert.equal(tigerToTaekwondo('tiger.red'), 'songahm.camo_recommended');
  assert.equal(tigerToTaekwondo('mini_tiger.white'), 'songahm.orange');
  const mixed = proposePromotion({ canonicalId: 'tiger.green', tigerSession: false });
  assert.equal(mixed.proposedRankId, 'songahm.yellow');
  assert.equal(mixed.testType, 'tiger_to_tkd');
  const tigerDay = proposePromotion({ canonicalId: 'tiger.green', tigerSession: true });
  assert.equal(tigerDay.proposedRankId, 'tiger.suri');
  assert.equal(tigerDay.testType, 'color');
});

test('black belt midterms keep the current rank; degree tests move up one degree', () => {
  const midterm = proposePromotion({ canonicalId: 'songahm.bb1', tigerSession: false, eventName: 'Black belt midterm' });
  assert.equal(midterm.outcome, 'midterm');
  assert.equal(midterm.proposedRankId, 'songahm.bb1');
  assert.equal(midterm.promotes, false);
  const degree = proposePromotion({ canonicalId: 'songahm.bb1', tigerSession: false, eventName: 'December belt test' });
  assert.equal(degree.testType, 'degree');
  assert.equal(degree.proposedRankId, 'songahm.bb2');
  assert.equal(degree.promotes, true);
  const kept = applyException({ proposal: degree, outcome: 'midterm', tigerSession: false });
  assert.equal(kept.outcome, 'midterm');
  assert.equal(kept.newRankId, 'songahm.bb1');
  assert.equal(kept.promotes, false);
});

test('no-show, did not pass, double promotion, and a manual rank', () => {
  const proposal = proposePromotion({ canonicalId: 'songahm.orange', tigerSession: false });
  const noShow = applyException({ proposal, outcome: 'no_show', tigerSession: false });
  assert.equal(noShow.promotes, false);
  assert.equal(noShow.newRankId, 'songahm.orange');
  const fail = applyException({ proposal, outcome: 'not_passed', tigerSession: false });
  assert.equal(fail.promotes, false);
  const doubled = applyException({ proposal, testType: 'double', tigerSession: false });
  assert.equal(doubled.newRankId, 'songahm.camo_recommended');
  assert.equal(doubled.testType, 'double');
  assert.equal(doubled.promotes, true);
  const manual = applyException({ proposal, testType: 'manual', newRankId: 'songahm.green_recommended', tigerSession: false });
  assert.equal(manual.newRankId, 'songahm.green_recommended');
  assert.equal(manual.testType, 'manual');
});

test('Tiger session detection and promotion routes', () => {
  assert.equal(tigerSessionFromEvent({ programCode: 'tiger' }), true);
  assert.equal(tigerSessionFromEvent({ programCode: 'songahm' }), false);
  assert.equal(tigerSessionFromEvent({ name: 'Tiger belt test' }), true);
  assert.equal(tigerSessionFromEvent({ name: 'December belt test' }), false);
  assert.equal(isTestingPromotionsPath('GET', ['v1', 'testing-events', 'x', 'promotions']), true);
  assert.equal(isTestingPromotionsPath('POST', ['v1', 'testing-events', 'x', 'promotions', 'confirm']), true);
  assert.equal(isTestingPromotionsPath('POST', ['v1', 'testing-sessions', 'x', 'promotions', 'undo']), true);
});

test('review screen sample uses invented names, black frames, and a confirm button', () => {
  const js = readFileSync(join(root, '../ui/promote-testers.js'), 'utf8');
  const css = readFileSync(join(root, '../ui/promote-testers.css'), 'utf8');
  const sandbox: { CrmPromoteTesters?: { sample: () => unknown; render: (model: unknown) => string } } = {};
  vm.runInNewContext(js, sandbox);
  const api = sandbox.CrmPromoteTesters!;
  const html = api.render(api.sample());
  assert.match(html, /Promote testers/);
  assert.match(html, /Confirm promotions/);
  assert.match(html, /Ada Nguyen/);
  assert.match(html, /Tiger to Taekwondo/);
  assert.match(html, /is-black/);
  assert.match(html, /Already done|Done/);
  assert.equal(/gold/i.test(html), false);
  assert.match(css, /border: 2px solid #141414/);
  assert.equal(/gold/i.test(css), false);
  assert.match(css, /min-width: 768px/);
  assert.match(css, /max-width: 1180px/);
  assert.match(css, /background: #fff/);
});
