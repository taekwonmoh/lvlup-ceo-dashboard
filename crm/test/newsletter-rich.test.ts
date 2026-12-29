/**
 * The new editor tools, on the server side: the one thing the cleaner now lets through (a font from a
 * short list), everything it still refuses, the preview line, and emoji from the editor to the email.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { cleanPreheader, deliveredParts, wrapNewsletter } from '../src/newsletter-render.ts';
import { NEWSLETTER_FONTS, newsletterFontStack, newsletterPlainText, sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { readPreheader } from '../src/newsletter-studio.ts';

const PERSON = { first: 'Riley', last: 'Sample', familyLast: 'Sample', name: 'Riley Sample' };
const UNSUB = 'https://crm.example.test/v1/unsubscribe?t=sample';
const send = (html: string, preheader = '') => deliveredParts({ brand: 'lvlup', html, person: PERSON, locationId: 'verona', unsubscribeUrl: UNSUB, preheader })!;

test('a font is kept only when it is one of the seven listed, word for word', () => {
  assert.deepEqual(Object.keys(NEWSLETTER_FONTS), ['system', 'arial', 'georgia', 'times', 'trebuchet', 'verdana', 'mono']);
  for (const stack of Object.values(NEWSLETTER_FONTS)) {
    assert.doesNotMatch(stack, /["']/, 'no quotation mark, so it fits inside style=""');
    assert.equal(sanitizeNewsletterHtml(`<p style="font-family:${stack}">Hi</p>`), `<p style="font-family:${stack}">Hi</p>`);
  }
  // As a browser writes it: spaces, and quotation marks around a name of two words.
  assert.equal(sanitizeNewsletterHtml('<span style="font-family: Georgia, &quot;Times New Roman&quot;, Times, serif;">Hi</span>'),
    '<span style="font-family:Georgia, Times New Roman, Times, serif">Hi</span>');
  assert.equal(sanitizeNewsletterHtml(`<p style="text-align: center; font-family: 'Courier New', Courier, monospace">Hi</p>`),
    '<p style="text-align:center;font-family:Courier New, Courier, monospace">Hi</p>');
  assert.equal(newsletterFontStack('VERDANA,  Geneva , sans-serif'), NEWSLETTER_FONTS.verdana);
  // Any other font is dropped. So is a font fetched from somewhere, and a stack with something added.
  for (const bad of ['Comic Sans MS', 'Georgia', 'Georgia, Times New Roman, Times, serif, url(https://x.test/f.woff)', 'expression(alert(1))', 'Lobster, cursive']) {
    const out = sanitizeNewsletterHtml(`<p style="font-family:${bad}">Hi</p>`);
    assert.doesNotMatch(out, /font-family|url|expression|Lobster|Comic/, bad);
  }
  // Something added after the font is judged by itself, and refused.
  assert.equal(sanitizeNewsletterHtml('<p style="font-family:Arial, Helvetica, sans-serif; background:url(https://x.test/p.gif)">Hi</p>'), '<p style="font-family:Arial, Helvetica, sans-serif">Hi</p>');
  assert.equal(sanitizeNewsletterHtml('<font face="Georgia">Hi</font>'), 'Hi', 'the old font tag is not let in');
});

test('the cleaner still refuses scripts, handlers, styles from elsewhere, forms and the usual tricks', () => {
  const refused: [string, RegExp][] = [
    ['<p>Hi</p><script>alert(1)</script>', /script|alert/],
    ['<p onclick="alert(1)" onmouseover=alert(2)>Hi</p>', /onclick|onmouseover|alert/],
    ['<img src="https://x.test/a.png" onerror="alert(1)" onload=x>', /onerror|onload/],
    ['<a href="javascript:alert(1)">Hi</a>', /javascript|<a/],
    ['<a href="http://x.test/">Hi</a>', /http:|<a/],
    ['<a href="data:text/html,<script>x</script>">Hi</a>', /data:|<a|script/],
    ['<style>@import url(https://x.test/a.css); p { color: red }</style><p>Hi</p>', /style|import|color/],
    ['<link rel="stylesheet" href="https://x.test/a.css"><p>Hi</p>', /link|stylesheet/],
    ['<meta http-equiv="refresh" content="0;url=https://x.test"><p>Hi</p>', /meta|refresh/],
    ['<form action="https://x.test/collect"><input name="card"><button>Go</button><textarea>x</textarea></form>', /form|input|button|textarea|collect/],
    ['<iframe src="https://x.test/"></iframe><object data="x"></object><embed src="x"><svg onload="x"><circle/></svg>', /iframe|object|embed|svg/],
    ['<p style="background:url(https://x.test/pixel.gif)">Hi</p>', /url|pixel/],
    ['<p style="background-image:url(https://x.test/pixel.gif);behavior:url(x.htc);width:expression(alert(1))">Hi</p>', /url|behavior|expression/],
    ['<p style="position:fixed;top:0;left:0;opacity:0;visibility:hidden;font-size:0">Hi</p>', /position|opacity|visibility/],
    ['<img src="https://x.test/a.png" srcset="https://x.test/track.png 2x">', /srcset|track/],
    ['<img src="http://x.test/pixel.gif" width="1" height="1">', /<img/],
    ['<img src="data:image/png;base64,AAAA">', /<img/],
    ['<img src="//x.test/pixel.gif">', /<img/],
    ['<p class="x" id="y" data-track="z" contenteditable="true">Hi</p>', /class|id=|data-track|contenteditable/],
    ['<base href="https://x.test/"><p>Hi</p>', /base/],
    ['<video src="https://x.test/v.mp4" autoplay></video><audio src="x"></audio>', /video|audio/],
    ['<!-- a note --><p>Hi<!--[if mso]><v:rect>x</v:rect><![endif]--></p>', /<!--|mso|v:rect/],
  ];
  for (const [html, never] of refused) assert.doesNotMatch(sanitizeNewsletterHtml(html), never, html);
  // What the new tools write goes through as it is.
  const made = '<div align="center" style="text-align:center"><img src="/v1/newsletters/images/00000000-0000-4000-8000-0000000000a1" alt="A &amp; B" width="600" data-nl-image="00000000-0000-4000-8000-0000000000a1" style="display:block;width:100%;max-width:600px;height:auto;margin-left:auto;margin-right:auto"></div>' +
    '<p>Hi <b>there</b> <i>you</i> <u>all</u></p><ol style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">One</li></ol>';
  assert.equal(sanitizeNewsletterHtml(made), made);
});

test('the email as sent: the width of a picture, a list, a font and emoji come out as written', () => {
  const id = '00000000-0000-4000-8000-0000000000a1';
  const html = sanitizeNewsletterHtml(
    `<div align="center" style="text-align:center"><img src="/v1/newsletters/images/${id}" alt="Belt test" width="360" data-nl-image="${id}" style="display:block;width:360px;max-width:100%;height:auto;margin-left:auto;margin-right:auto"></div>` +
    '<h2 style="font-family:Georgia, Times New Roman, Times, serif">Party time \u{1F389}</h2>' +
    '<ul style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Uniform \u{1F94B}</li><li style="margin:0 0 6px 0">Water</li></ul>' +
    '<p>Hi {first} \u{1F44B}\u{1F3FD} from all of us \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} \u{1F1FA}\u{1F1F8} \u2764\uFE0F</p>');
  const mail = send(html);
  // Outlook reads width="360". Gmail and Apple Mail read the style. A phone shrinks it, and the height follows.
  assert.match(mail.html, /<div align="center" style="text-align:center"><img src="cid:nl-[0-9a-f]+" alt="Belt test" width="360" data-nl-image="[0-9a-f-]+" style="display:block;width:360px;max-width:100%;height:auto;margin-left:auto;margin-right:auto"><\/div>/);
  assert.doesNotMatch(mail.html, /<img[^>]*cid:nl-[^>]*height="/);
  assert.match(mail.html, /<h2 style="font-family:Georgia, Times New Roman, Times, serif">Party time \u{1F389}<\/h2>/u);
  assert.match(mail.html, /<ul style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Uniform \u{1F94B}<\/li><li style="margin:0 0 6px 0">Water<\/li><\/ul>/u);
  const words = 'Hi Riley \u{1F44B}\u{1F3FD} from all of us \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} \u{1F1FA}\u{1F1F8} \u2764\uFE0F';
  assert.ok(mail.html.includes(`<p>${words}</p>`), 'a hand with a skin tone, a family of four, a flag and a red heart, each whole');
  assert.ok(mail.text.includes(words));
  assert.ok(mail.text.includes('Uniform \u{1F94B}\nWater'));
  assert.match(mail.html, /<meta charset="utf-8">/);
  assert.equal(sanitizeNewsletterHtml(html), html, 'saved again, nothing moves');
  assert.equal(newsletterPlainText('<p>\u{1F468}\u200D\u{1F469}\u200D\u{1F467}</p>'), '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}');
});

test('the preview line is in the email and not on the page, and an empty one changes nothing', () => {
  const html = '<p>Hi {first}</p>';
  const plain = send(html);
  assert.equal(send(html, '').html, plain.html);
  assert.equal(send(html, '   ').html, plain.html);
  const lined = send(html, 'Belt test dates <inside> & more \u{1F94B}');
  assert.match(lined.html, /<body[^>]*>\n<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">Belt test dates &lt;inside&gt; &amp; more \u{1F94B}(&#847;&zwnj;&nbsp;){40}<\/div>\n<table/u);
  assert.equal(lined.html.replace(/<div style="display:none[^>]*>[\s\S]*?<\/div>\n/, ''), plain.html, 'the rest of the email is the same');
  assert.equal(lined.text, plain.text, 'the plain text has no preview line');
  assert.match(wrapNewsletter({ brand: 'goninja', bodyHtml: '<p>Hi</p>', preheader: 'Open gym' }), />Open gym&#847;/);
  assert.equal(cleanPreheader('  Two\n lines  '), 'Two lines');
  assert.equal(readPreheader('Open gym is back \u{1F389}'), 'Open gym is back \u{1F389}');
  assert.throws(() => readPreheader('x'.repeat(151)), /under 150 characters/);
  assert.throws(() => readPreheader('Hi {first}'), /cannot use a name tag/);
  assert.throws(() => readPreheader('<b>Hi</b>'), /plain words/);
});

test('the arithmetic of a dragged corner, and the words the page writes for a picture', () => {
  const context = createContext({ console, setTimeout, clearTimeout, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], body: { contains: () => false } } }) as any;
  runInContext(readFileSync(new URL('../ui/newsletter-studio.js', import.meta.url), 'utf8'), context);
  const tools = context.CrmNewsletterStudio.tools;
  // Right corners grow to the right, left corners to the left.
  assert.equal(tools.resizedWidth(300, 150, 50, 0, 'se', false), 350);
  assert.equal(tools.resizedWidth(300, 150, 50, 0, 'ne', false), 350);
  assert.equal(tools.resizedWidth(300, 150, 50, 0, 'sw', false), 250);
  assert.equal(tools.resizedWidth(300, 150, -50, 0, 'nw', false), 350);
  // Up or down counts too, by the shape of the picture: 25 down on a picture twice as wide as high is 50 wider.
  assert.equal(tools.resizedWidth(300, 150, 0, 25, 'se', false), 350);
  assert.equal(tools.resizedWidth(300, 150, 0, 25, 'ne', false), 250);
  // The direction that moved more is the one that counts.
  assert.equal(tools.resizedWidth(300, 150, 10, 40, 'se', false), 380);
  // A centered picture grows on both sides.
  assert.equal(tools.resizedWidth(300, 150, 50, 0, 'se', true), 400);
  // Never under 40, never over the email column, always whole pixels.
  assert.equal(tools.resizedWidth(300, 150, -5000, 0, 'se', false), 40);
  assert.equal(tools.resizedWidth(300, 150, 5000, 0, 'se', false), 600);
  assert.equal(tools.resizedWidth(300.4, 150.2, 10.3, 0, 'se', false), 311);
  assert.equal(tools.clampWidth('abc'), 40);
  // The words for a picture and a banner pass the cleaner unchanged.
  const id = '00000000-0000-4000-8000-0000000000a1';
  const banner = tools.bannerHtml(id, '/v1/newsletters/images/' + id, 'Kicks & "punches" <now>');
  assert.equal(sanitizeNewsletterHtml(banner), banner);
  assert.match(banner, /alt="Kicks &amp; punches now" width="600" data-nl-image="[0-9a-f-]+" style="display:block;width:100%;max-width:600px;height:auto;margin-left:auto;margin-right:auto"><\/div>$/);
  const left = tools.imageHtml(id, '/v1/newsletters/images/' + id, '', 9999, 'left');
  assert.equal(sanitizeNewsletterHtml(left), left);
  assert.match(left, /^<div align="left" style="text-align:left"><img [^>]*width="600" [^>]*style="display:block;width:600px;max-width:100%;height:auto;margin-left:0;margin-right:auto"><\/div>$/);
  assert.deepEqual({ ...tools.FONT_STACKS }, { ...NEWSLETTER_FONTS });
  // Every emoji of the row is kept whole by the cleaner, the ones made of several marks too.
  assert.ok(tools.EMOJI.length >= 24);
  for (const one of tools.EMOJI) assert.equal(sanitizeNewsletterHtml(`<p>${one}</p>`), `<p>${one}</p>`);
  assert.ok(tools.EMOJI.some((one: string) => one.includes('\u200D')) && tools.EMOJI.some((one: string) => /\p{Regional_Indicator}{2}/u.test(one)));
});
