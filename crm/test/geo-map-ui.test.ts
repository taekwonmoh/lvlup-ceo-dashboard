/**
 * Student-map UI wiring (source assertions — staff.js is a DOM IIFE). Proves the map
 * view is reachable, reads the live aggregation endpoint, toggles schools client-side,
 * and that the renderer fetches no external map tiles.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('staff.js wires the student map view to the read endpoint', () => {
  const js = read('../ui/staff.js');
  assert.match(js, /studentMapView\(\)/);
  assert.match(js, /if \(view === 'map'\)/);
  assert.match(js, /\/v1\/geo\/students/);
  assert.match(js, /data-view="map"/);         // the HQ entry card
  assert.match(js, /act === 'geo-toggle'/);    // school toggle
});

test('geo-map renderer and centroids make no network calls', () => {
  const map = read('../ui/geo-map.js');
  const cents = read('../ui/geo-centroids.js');
  assert.match(map, /CrmGeoMap/);
  // No data fetches; the only URL is the inline SVG namespace (w3.org).
  assert.equal(/fetch\(|XMLHttpRequest/.test(map), false);
  assert.equal(/https?:\/\//.test(map.replace(/https?:\/\/www\.w3\.org\/\d{4}\/svg/g, '')), false);
  assert.match(cents, /CrmGeoCentroids/);
  assert.equal(/fetch\(|XMLHttpRequest/.test(cents), false);
  // No member home addresses baked in — only postal centroids + school coords.
  assert.match(cents, /POSTALS/);
  assert.match(cents, /SCHOOLS/);
});

test('staff.html loads the map modules before staff.js', () => {
  const html = read('../preview/staff.html');
  const iC = html.indexOf('ui/geo-centroids.js');
  const iM = html.indexOf('ui/geo-map.js');
  const iS = html.indexOf('ui/staff.js');
  assert.ok(iC > 0 && iM > 0 && iS > 0);
  assert.ok(iC < iS && iM < iS);
});
