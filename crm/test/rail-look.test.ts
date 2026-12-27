/** The side menu of the staff CRM: the look of the families' sidebar, blue for LVLUP and red for Go Ninja. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = (name: string) => readFileSync(new URL('../ui/' + name, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const portal = css('portal.css');
const side = css('side.css');
const ipad = css('ipad.css');
/** What the rules with exactly this selector say, all of them. */
function rule(sheet: string, selector: string): string {
  const found = [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, names]) => names.split(/,\s*(?![^()]*\))/).some((one) => one.trim() === selector));
  assert.ok(found.length, selector);
  return found.map((row) => row[2]).join(';');
}
const value = (body: string, name: string) => [...body.matchAll(new RegExp('(?:^|[;\\s])' + name + ':\\s*([^;]+)', 'g'))].at(-1)?.[1].trim() || '';

const STAFF = 'body[data-app="staff"] .rail';
const blue = rule(portal, STAFF);
const red = rule(side, 'html[data-side="goninja"] ' + STAFF);

test('LVLUP, Both and a page with no side have the colors of the families\' sidebar', () => {
  assert.equal(value(blue, 'background'), 'radial-gradient(80% 40% at 20% 0%, var(--rail-glow), transparent 60%), var(--rail-bg)');
  assert.equal(value(blue, '--rail-bg'), '#0a0a0a');
  assert.equal(value(blue, '--rail-glow'), 'rgba(37, 99, 235, 0.45)');
  assert.equal(value(blue, '--rail-box'), 'rgba(37, 99, 235, 0.16)');
  assert.equal(value(blue, '--rail-line'), '#2563eb');
  const on = rule(portal, STAFF + ' .railbtn.on');
  assert.match(on, /border-left-color: var\(--rail-line\)[\s\S]*background: var\(--rail-box\)[\s\S]*color: #fff/);
  assert.equal(on, rule(portal, STAFF + ' .navbtn.on'), 'the iPad draws some pages with the class of the phone bar');
});

test('Go Ninja is the same design: it only changes the three colors of the side menu', () => {
  const names = red.split(';').map((row) => row.split(':')[0].trim()).filter(Boolean);
  assert.deepEqual(names.filter((name) => name.startsWith('--')), ['--rail-glow', '--rail-line', '--rail-box']);
  assert.deepEqual(names.filter((name) => /color|background|border/.test(name)), []);
  assert.equal(/\.railbtn/.test(side), false);
});

test('ipad.css moves and sizes the side menu and leaves its colors alone', () => {
  for (const [, names, body] of ipad.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\.rail(btn|-toggle|-label)?\b/.test(names) || /data-app="member"/.test(names)) continue;
    assert.doesNotMatch(body.replace('background: transparent;', ''), /(?:^|[\s;])(?:color|background|border-right):/, names.trim());
  }
});

test('every word on the side menu can be read, also where the glow is brightest', () => {
  type Color = [number, number, number, number];
  const read = (text: string): Color => {
    const hex = /^#([0-9a-f]{3,6})$/i.exec(text.trim())?.[1];
    if (hex) return [...(hex.length === 3 ? [...hex].map((x) => x + x) : hex.match(/../g)!).map((x) => parseInt(x, 16)), 1] as Color;
    return text.match(/[\d.]+/g)!.map(Number) as Color;
  };
  const over = (top: Color, under: Color): Color => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Color;
  const light = (c: Color) => c.slice(0, 3).map((x) => x / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (words: Color, under: Color) => { const [a, b] = [light(over(words, under)), light(under)].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05); };
  const words = read(value(rule(portal, STAFF + ' .railbtn'), 'color'));
  const label = read(value(rule(portal, STAFF + ' .rail-label'), 'color'));
  const hover = read(value(rule(portal, STAFF + ' .railbtn:hover'), 'background'));
  const list = read(value(rule(side, '.rail .sd-list'), 'background'));
  const small = read(value(rule(side, '.rail .sd-words'), 'color'));
  const white = read('#fff');
  for (const [name, colors] of [['LVLUP', blue], ['Go Ninja', red]]) {
    const black = read(value(blue, '--rail-bg'));
    const box = read(value(colors, '--rail-box'));
    for (const ground of [black, over(read(value(colors, '--rail-glow')), black)]) {
      for (const [what, top, under] of [['a page', words, ground], ['a page under the pointer', words, over(hover, ground)], ['a section', label, ground], ['the chosen page', white, over(box, ground)], ['the side in the list', small, over(box, list)], ['a side under the pointer', small, over(hover, list)]] as [string, Color, Color][]) {
        assert.ok(contrast(top, under) >= 4.5, `${name}, ${what}: ${contrast(top, under).toFixed(2)}`);
      }
    }
  }
});

test('the look names nothing outside the side menu, so no other part of a staff page changes', () => {
  const look = portal.slice(portal.indexOf('body[data-app="staff"] { --rail-top: 105px; }'));
  assert.ok(look.length > 500 && look.length < 4000, 'the look is the last part of portal.css');
  const rules = [...look.replace(/@media[^{]*\{/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 10);
  for (const [, names, body] of rules) {
    // Where the menu sticks is a number that only the menu reads.
    if (/^\s*--rail-top:[^;]+;\s*$/.test(body)) continue;
    for (const one of names.split(/,\s*(?![^()]*\))/)) assert.match(one.trim(), /^body\[data-app="staff"\] \.rail(?![\w-])/, one.trim());
  }
  assert.deepEqual([...new Set([...portal.matchAll(/var\(--rail-top\)/g)].map((hit) => portal.lastIndexOf('{', hit.index!)).map((at) => portal.slice(portal.lastIndexOf('}', at) + 1, at).trim()))], ['body[data-app="staff"] .rail']);
  for (const sheet of [side, ipad]) assert.equal(/--rail-top/.test(sheet), false);
});

test('on the live desk the menu is as tall as the window under the place where release 3 puts it', () => {
  const at = /body\[data-app="staff"\] \.desk-title ~ \.desk \.rail \{ top: (\d+px);/.exec(portal);
  assert.ok(at);
  assert.match(portal, new RegExp('@media \\(min-width: 1181px\\) \\{ body\\[data-app="staff"\\] \\.desk-title ~ \\.desk \\{ --rail-top: ' + at[1] + '; \\} \\}'));
  // The iPad keeps release 3's own place and size.
  const tablet = /body\[data-app="staff"\] \.rail \{([^}]*)\}/.exec(ipad)![1];
  assert.match(tablet, /top: calc\(113px \+ env\(safe-area-inset-top\)\);[\s\S]*height: calc\(100dvh - 113px - env\(safe-area-inset-top\)\);/);
});
