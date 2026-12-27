import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeNewsletterHtml } from '../src/html-sanitize.ts';

test('newsletter HTML keeps https images and drops scripts and http images', () => {
  const clean = sanitizeNewsletterHtml('<p>Hello</p><img src="https://staff.lvlupma.com/images/lvlup-logo.png" alt="LVLUP"><script>alert(1)</script><img src="http://example.test/x.png"><a href="https://lvlupma.com">Site</a>');
  assert.match(clean, /<p>Hello<\/p>/);
  assert.match(clean, /https:\/\/staff\.lvlupma\.com\/images\/lvlup-logo\.png/);
  assert.equal(clean.includes('script'), false);
  assert.equal(clean.includes('http://example.test'), false);
  assert.match(clean, /href="https:\/\/lvlupma.com\/"/);
});
