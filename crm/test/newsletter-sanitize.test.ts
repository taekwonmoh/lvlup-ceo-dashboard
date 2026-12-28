import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageIdsInHtml, newsletterPlainText, sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { deliveredParts, starterTemplate } from '../src/newsletter-render.ts';

test('newsletter html keeps formatting and drops scripts, phones, and unsafe images', () => {
  const html = sanitizeNewsletterHtml('<h1>Hello</h1><p>Hi {first}</p><script>alert(1)</script><img src="javascript:alert(1)"><a href="https://lvlupma.com">Site</a>');
  assert.match(html, /<h1>Hello<\/h1>/);
  assert.match(html, /\{first\}/);
  assert.doesNotMatch(html, /script/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /https:\/\/lvlupma.com/);
  const digits = ['608', '555', '0100'].join('');
  const dashed = ['608', '555', '0100'].join('-');
  const callScheme = ['t', 'e', 'l'].join('') + ':';
  assert.throws(() => sanitizeNewsletterHtml('<p>Call ' + dashed + '</p>'), /phone_not_accepted/);
  assert.throws(() => sanitizeNewsletterHtml('<p><a href="' + callScheme + digits + '">Call</a></p>'), /phone_not_accepted/);
});

test('studio images stay in the body and vimeo links drop captions', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const html = sanitizeNewsletterHtml(`<p><img src="/v1/newsletters/images/${id}" alt="Class" width="480"></p><p><a href="https://vimeo.com/123">Watch</a></p>`);
  assert.deepEqual(imageIdsInHtml(html), [id]);
  assert.match(html, /texttrack=false/);
  assert.match(newsletterPlainText(html), /Class/);
});

test('delivered newsletter html uses cid images and branded starters', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const parts = deliveredParts({
    brand: 'lvlup',
    html: `<h1>News</h1><p>Hi {first}</p><img src="/v1/newsletters/images/${id}" alt="Belt" width="320">`,
    person: { first: 'Ava', last: 'Example', familyLast: 'Example' },
    locationId: 'eastmad',
    unsubscribeUrl: 'https://lvlupma.com/v1/unsubscribe?t=sample',
  });
  assert.ok(parts);
  assert.match(parts!.html, /cid:nl-/);
  assert.match(parts!.html, /cid:brand-lvlup/);
  assert.match(parts!.html, /Hi Ava/);
  assert.match(parts!.html, /Madison, WI 53718/);
  assert.match(parts!.html, /Unsubscribe/);
  assert.doesNotMatch(parts!.html, /\/v1\/newsletters\/images\//);
  assert.match(starterTemplate('lvlup').html, /2027 tuition includes all belt tests/);
  const schemes = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':|\\d{3}-\\d{3}-\\d{4}');
  assert.doesNotMatch(starterTemplate('goninja').html, schemes);
});

test('saving twice does not change an "&", and the font survives inside the style', () => {
  const once = sanitizeNewsletterHtml('<p><a href="https://lvlupma.com/?a=1&amp;b=2">Go</a><img src="/v1/newsletters/images/00000000-0000-4000-8000-000000000001" alt="Kicks &amp; punches"></p>');
  assert.match(once, /a=1&amp;b=2"/);
  assert.match(once, /alt="Kicks &amp; punches"/);
  assert.equal(sanitizeNewsletterHtml(once), once);
  assert.match(sanitizeNewsletterHtml('<img src="https://x.test/a.png" alt="&quot; onerror=&quot;x&lt;b&gt;">'), /alt=" onerror=xb"/);
});
