/**
 * A newsletter as blocks (src/newsletter-doc.ts): what a bot sends is checked and written as the
 * studio keeps it, and what the studio keeps is read back as blocks without losing a letter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { compileBlocks, DOC_LIMITS, parseBlocks, readDoc, type NewsletterBlock, type Problem } from '../src/newsletter-doc.ts';
import { deliveredParts } from '../src/newsletter-render.ts';
import { NEWSLETTER_FONTS, sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { OLD_DRAFTS, OLD_DRAFT_PERSON, OLD_DRAFT_UNSUBSCRIBE } from './fixtures/newsletter-old-drafts.ts';

const IMAGE = '00000000-0000-4000-8000-0000000000a1';
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';

const EVERY_BLOCK = [
  { type: 'banner', imageId: IMAGE, alt: 'Kids in white uniforms kicking pads', link: 'https://example.test/camp' },
  { type: 'heading', text: 'Camp is <i>back</i> & better \u{1F389}', level: 2, align: 'center', font: 'georgia' },
  { type: 'text', text: `Hi {first}, <b>bold</b>, <u>under</u> and a <a href="https://example.test/a?x=1&y=2">link</a>.<br>2 < 3 ${FAMILY} \u{1F44B}\u{1F3FD} \u{1F1FA}\u{1F1F8}` },
  { type: 'list', style: 'number', items: ['Bring <b>water</b>', 'A line in <span style="font-family:mono">mono</span>'], font: 'verdana' },
  { type: 'list', items: ['Just one'] },
  { type: 'image', imageId: IMAGE, alt: 'A high kick', width: 300, align: 'right', link: 'https://example.test/p' },
  { type: 'image', imageId: IMAGE, alt: 'The whole class' },
  { type: 'button', label: 'Save a spot & go', url: 'https://example.test/camp?a=1&b=2', align: 'center' },
  { type: 'divider' },
  { type: 'spacer', size: 32 },
  { type: 'text', text: 'See you on the mat.', align: 'right', font: 'trebuchet' },
];

function good(value: unknown, opts: { whole: boolean; keepHtml?: Set<string> } = { whole: true }) {
  const read = readDoc(value, opts);
  assert.ok(read.ok, JSON.stringify(!read.ok && read.problems));
  return read.doc;
}
function bad(value: unknown, opts: { whole: boolean; keepHtml?: Set<string> } = { whole: true }): Problem[] {
  const read = readDoc(value, opts);
  assert.ok(!read.ok, 'this should have been refused');
  return read.problems;
}
const doc = (blocks: unknown[], more: Record<string, unknown> = {}) => ({ version: 1, subject: 'Spring news', blocks, ...more });
const problemAt = (problems: Problem[], at: string) => problems.find(row => row.at === at)?.problem || '';

test('every kind of block is written the way the studio keeps it, and the cleaner changes nothing', () => {
  const read = good(doc(EVERY_BLOCK, { subject: `  Spring   break camp \u{1F389} ${FAMILY} `, preheader: ' Three days of kicks,\n games and friends \u{1F94B} ' }));
  assert.equal(read.subject, `Spring break camp \u{1F389} ${FAMILY}`);
  assert.equal(read.preheader, 'Three days of kicks, games and friends \u{1F94B}');
  const html = read.html!;
  assert.equal(sanitizeNewsletterHtml(html), html, 'what is written is what is saved');
  assert.ok(html.startsWith(`<div align="center" style="text-align:center"><a href="https://example.test/camp"><img src="/v1/newsletters/images/${IMAGE}" alt="Kids in white uniforms kicking pads" width="600" data-nl-image="${IMAGE}" style="display:block;width:100%;max-width:600px;height:auto;margin-left:auto;margin-right:auto"></a></div>`));
  assert.ok(html.includes(`<h2 style="text-align:center;font-family:${NEWSLETTER_FONTS.georgia}">Camp is <i>back</i> &amp; better \u{1F389}</h2>`));
  assert.ok(html.includes(`<p>Hi {first}, <b>bold</b>, <u>under</u> and a <a href="https://example.test/a?x=1&amp;y=2">link</a>.<br>2 &lt; 3 ${FAMILY} \u{1F44B}\u{1F3FD} \u{1F1FA}\u{1F1F8}</p>`));
  assert.ok(html.includes(`<ol style="margin:0 0 16px 24px;padding:0;font-family:${NEWSLETTER_FONTS.verdana}"><li style="margin:0 0 6px 0">Bring <b>water</b></li><li style="margin:0 0 6px 0">A line in <span style="font-family:${NEWSLETTER_FONTS.mono}">mono</span></li></ol>`));
  assert.ok(html.includes('<ul style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Just one</li></ul>'));
  assert.ok(html.includes(`<div align="right" style="text-align:right"><a href="https://example.test/p"><img src="/v1/newsletters/images/${IMAGE}" alt="A high kick" width="300" data-nl-image="${IMAGE}" style="display:block;width:300px;max-width:100%;height:auto;margin-left:auto;margin-right:0"></a></div>`));
  assert.ok(html.includes('width="480"'), 'a picture with no width is 480');
  assert.ok(html.includes('<p style="text-align:center"><a class="nl-btn" href="https://example.test/camp?a=1&amp;b=2">Save a spot &amp; go</a></p>'));
  assert.ok(html.includes('<div style="height:1px;line-height:1px;font-size:1px;background-color:#e5e7eb;margin:24px 0">&nbsp;</div><div style="height:32px;line-height:32px;font-size:1px">&nbsp;</div>'));
  assert.ok(html.endsWith(`<p style="text-align:right;font-family:${NEWSLETTER_FONTS.trebuchet}">See you on the mat.</p>`));
  assert.deepEqual(read.images.map(row => row.at), ['blocks[0].imageId', 'blocks[5].imageId', 'blocks[6].imageId']);

  // Read back, it is the same blocks. Written again, it is the same HTML.
  const back = parseBlocks(html);
  assert.deepEqual(back, read.blocks);
  assert.deepEqual(back.map(block => block.type), ['banner', 'heading', 'text', 'list', 'list', 'image', 'image', 'button', 'divider', 'spacer', 'text']);
  assert.equal(compileBlocks(back), html);
  // And sent back by the bot as it read them, nothing moves.
  assert.equal(good(doc(back)).html, html);

  // The email itself: the button is drawn, the pictures travel inside, the name is filled in.
  const mail = deliveredParts({ brand: 'lvlup', html, person: OLD_DRAFT_PERSON, locationId: 'verona', unsubscribeUrl: OLD_DRAFT_UNSUBSCRIBE, preheader: read.preheader })!;
  assert.match(mail.html, /<img src="cid:nl-[0-9a-f]+" alt="A high kick" width="300" /);
  assert.match(mail.html, /<a class="nl-btn" href="https:\/\/example\.test\/camp\?a=1&amp;b=2" style="[^"]*background[^"]*">Save a spot &amp; go<\/a>/);
  assert.ok(mail.html.includes(`Hi ${OLD_DRAFT_PERSON.first}, <b>bold</b>`));
  assert.ok(mail.html.includes(`${FAMILY} \u{1F44B}\u{1F3FD} \u{1F1FA}\u{1F1F8}`));
  assert.ok(mail.html.includes('>Three days of kicks, games and friends \u{1F94B}&#847;'));
  assert.ok(mail.text.includes('Bring water'));
});

test('every old newsletter reads as blocks and writes back letter for letter', () => {
  for (const old of OLD_DRAFTS) {
    const saved = sanitizeNewsletterHtml(old.html);
    const blocks = parseBlocks(saved);
    assert.equal(compileBlocks(blocks), saved, old.name);
    // A bot that reads it and sends every block back leaves it as it was.
    const keepHtml = new Set(blocks.flatMap(block => block.type === 'html' ? [block.html] : []));
    assert.equal(good(doc(blocks), { whole: false, keepHtml }).html, saved, old.name);
  }
  // The starter a person begins with is all typed blocks, so a bot can work on it.
  assert.deepEqual(parseBlocks(sanitizeNewsletterHtml(OLD_DRAFTS[0].html)).map(block => block.type), ['heading', 'text', 'text', 'button', 'text']);
  // A list the browser wrote without the spacing, a picture from the old Image button, a table: kept, as html.
  const table = '<table><tbody><tr><td>Mon</td><td>5 pm</td></tr></tbody></table>';
  assert.deepEqual(parseBlocks(`<p>Hi</p><ul><li>One</li></ul>${table}loose words<p>Bye</p>`), [
    { type: 'text', text: 'Hi' },
    { type: 'html', html: `<ul><li>One</li></ul>${table}loose words` },
    { type: 'text', text: 'Bye' },
  ]);
  for (const odd of ['', 'just words', '<p>never closed', '<div><div>nested</div></div><p></p>', '<p>a</p><p style="color:#ff0000">red</p>', '<h4>Small</h4><hr><p><span style="font-size:20px">Big</span></p>']) {
    assert.equal(compileBlocks(parseBlocks(odd)), odd, odd);
  }
});

test('what the studio buttons write is read as a banner, a picture and a list', () => {
  const context = createContext({ console, setTimeout, clearTimeout, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], body: { contains: () => false } } }) as any;
  runInContext(readFileSync(new URL('../ui/newsletter-studio.js', import.meta.url), 'utf8'), context);
  const tools = context.CrmNewsletterStudio.tools;
  const src = '/v1/newsletters/images/' + IMAGE;
  const html = tools.bannerHtml(IMAGE, src, 'Summer camp') + tools.imageHtml(IMAGE, src, 'A kick', 240, 'left') +
    `<ul style="${tools.LIST_STYLE}"><li style="${tools.ITEM_STYLE}">One</li><li style="${tools.ITEM_STYLE}">Two</li></ul>` +
    `<ol style="${tools.LIST_STYLE}"><li style="${tools.ITEM_STYLE}">First</li></ol>` +
    `<p style="font-family:${tools.FONT_STACKS.georgia}">A <b>bold</b> <span style="font-family:${tools.FONT_STACKS.mono}">word</span></p>`;
  assert.equal(sanitizeNewsletterHtml(html), html);
  assert.deepEqual(parseBlocks(html), [
    { type: 'banner', imageId: IMAGE, alt: 'Summer camp' },
    { type: 'image', imageId: IMAGE, alt: 'A kick', width: 240, align: 'left' },
    { type: 'list', style: 'bullet', items: ['One', 'Two'] },
    { type: 'list', style: 'number', items: ['First'] },
    { type: 'text', text: `A <b>bold</b> <span style="font-family:${NEWSLETTER_FONTS.mono}">word</span>`, font: 'georgia' },
  ] satisfies NewsletterBlock[]);
});

test('each problem says where it is and what to do about it', () => {
  const problems = bad({
    subject: 'Hi {first}', color: 'blue', preheader: 'x'.repeat(151),
    blocks: [
      { type: 'text', text: '<p>Hello</p> <script>alert(1)</script> {student}' },
      { type: 'image', src: 'https://x.example.test/a.png', width: 900 },
      { type: 'para', text: 'x' },
      { type: 'text', text: '<b>open', size: 3 },
      { type: 'heading', text: 'x', level: 5, font: 'Lobster', align: 'middle' },
      { type: 'html', html: '<p>Hi</p><img src="https://x.example.test/pixel.gif">' },
      { type: 'banner', imageId: IMAGE, alt: 'Late banner' },
      { type: 'button', label: 'Go', url: 'http://example.test' },
      { type: 'list', style: 'dots', items: [] },
      { type: 'text', text: 'Call <a href="tel:+16085550100">us</a> or <a href="https://example.test" onclick="x()">tap</a>' },
      { type: 'spacer', size: 200 },
      { type: 'text', text: '<i>one <b>two</i></b>' },
      'words',
    ],
  });
  const at = (place: string) => problems.filter(row => row.at === place).map(row => row.problem).join(' | ');
  assert.match(at('version'), /Add "version": 1/);
  assert.match(at('color'), /A newsletter has no "color"\. Its fields are version, brand, subject, preheader, audience, blocks\./);
  assert.match(at('subject'), /name tag like \{first\} is not filled in in the subject/);
  assert.match(at('preheader'), /151 characters long\. Keep it under 150/);
  assert.match(at('blocks[0].text'), /The tag <p> cannot be used here\..*Use a block of its own/);
  assert.match(at('blocks[0].text'), /The tag <script> cannot be used here/);
  assert.match(at('blocks[0].text'), /\{student\} is not a name tag\. The name tags are \{first\}, \{last\} and \{family_last\}\./);
  assert.match(at('blocks[1].src'), /An image block has no "src"\. Its fields are imageId, alt, width, align, link\./);
  assert.match(at('blocks[1].imageId'), /named by "imageId", not by an address\. Upload the file to \/v1\/bot\/newsletters\/images first/);
  assert.match(at('blocks[1].width'), /whole number of pixels from 40 to 600/);
  assert.match(at('blocks[2].type'), /"para" is not a kind of block\. The kinds are banner, heading, text, list, image, button, divider, spacer, html\./);
  assert.match(at('blocks[3].size'), /A text block has no "size"/);
  assert.match(at('blocks[3].text'), /<b> is never closed\. Add <\/b>/);
  assert.match(at('blocks[4].level'), /1, 2 or 3/);
  assert.match(at('blocks[4].font'), /"Lobster" is not one of the fonts\. Use "system", "arial", "georgia", "times", "trebuchet", "verdana", "mono"/);
  assert.match(at('blocks[4].align'), /"middle" is not a side\. Use "left", "center" or "right"\./);
  assert.match(at('blocks[5].html'), /can only show pictures that were uploaded/);
  assert.match(at('blocks[6]'), /A banner is the first block/);
  assert.match(at('blocks[7].url'), /must be a full address that starts with https:\/\//);
  assert.match(at('blocks[8].style'), /Use "bullet" or "number"/);
  assert.match(at('blocks[8].items'), /needs at least one/);
  assert.match(at('blocks[9].text'), /cannot include a phone number, or a link that calls or texts/);
  assert.match(at('blocks[9].text'), /A link is written <a href="https:\/\/\.\.\.">words<\/a>/);
  assert.match(at('blocks[10].size'), /from 8 to 64/);
  assert.match(at('blocks[11].text'), /<\/i> comes where <\/b> is expected/);
  assert.match(at('blocks[12]'), /A block is an object like/);
  for (const row of problems) {
    assert.ok(row.at && row.problem.length > 15 && row.problem.length < 400, JSON.stringify(row));
    assert.doesNotMatch(row.problem, /undefined|\[object|NaN/, row.problem);
  }
});

test('the limits, and the small things that are let through', () => {
  assert.match(problemAt(bad({ version: 2, subject: 'x', blocks: [{ type: 'divider' }] }), 'version'), /reads version 1 only/);
  assert.match(problemAt(bad('<p>Hi</p>'), 'newsletter'), /JSON object/);
  assert.match(problemAt(bad(doc([])), 'blocks'), /needs at least one/);
  assert.match(problemAt(bad(doc(Array.from({ length: DOC_LIMITS.blocks + 1 }, () => ({ type: 'divider' })))), 'blocks'), /at most 80 blocks/);
  assert.match(problemAt(bad(doc([{ type: 'divider' }, { type: 'spacer' }])), 'blocks'), /only gaps and lines/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'x'.repeat(5001) }])), 'blocks[0].text'), /5001 characters long\. Keep it under 5000/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'Hi' }], { subject: 'x'.repeat(201) })), 'subject'), /Keep it under 200/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'Hi' }], { subject: '<b>Hi</b>' })), 'subject'), /plain words/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'Hi' }], { preheader: 'Hi {first}' })), 'preheader'), /name tag/);
  assert.match(problemAt(bad(doc([{ type: 'banner', imageId: IMAGE }])), 'blocks[0].alt'), /"alt" is missing\. Say in a few words what the picture shows/);
  assert.match(problemAt(bad(doc([{ type: 'image', imageId: 'abc', alt: 'x' }])), 'blocks[0].imageId'), /missing or is not an id/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'Text us at 608 555 0100' }])), 'blocks[0].text'), /phone number/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'x <span style="font-family:Lobster">y</span>' }])), 'blocks[0].text'), /A span only sets a font/);
  assert.match(problemAt(bad(doc([{ type: 'text', text: 'x <b class="big">y</b>' }])), 'blocks[0].text'), /<b> takes no attributes/);
  assert.match(problemAt(bad(doc([{ type: 'button', label: '<b>Go</b>', url: 'https://example.test' }])), 'blocks[0].label'), /plain/);
  // An update may leave out what stays as it is, but it still says which shape it speaks.
  assert.deepEqual(good({ version: 1, subject: 'New subject' }, { whole: false }), { images: [], subject: 'New subject' });
  assert.deepEqual(good({ version: 1, preheader: '' }, { whole: false }), { images: [], preheader: '' });
  assert.match(problemAt(bad({ subject: 'x' }, { whole: false }), 'version'), /Add "version": 1/);
  // Kind things: a font by its full stack, quotation marks either way, <strong> and <em>, a name tag with its other name.
  const kind = good(doc([{ type: 'text', text: `<strong>a</strong> <em>b</em> <span style='font-family: Georgia, "Times New Roman", Times, serif;'>c</span> {first_name} &amp; &copy; AT&T`, font: 'default', align: 'left' }]));
  assert.equal(kind.html, `<p><strong>a</strong> <em>b</em> <span style="font-family:${NEWSLETTER_FONTS.georgia}">c</span> {first_name} &amp; &copy; AT&amp;T</p>`);
  assert.equal(sanitizeNewsletterHtml(kind.html!), kind.html);
  // An html block a person made is kept as it is when it is sent back the way it was read.
  const made = '<table><tbody><tr><td>Mon</td></tr></tbody></table><img src="https://cdn.example.test/old.png" alt="Old">';
  assert.equal(good(doc([{ type: 'html', html: made }]), { whole: false, keepHtml: new Set([made]) }).html, made);
  assert.match(problemAt(bad(doc([{ type: 'html', html: made + '<p>more</p>' }]), { whole: false, keepHtml: new Set([made]) }), 'blocks[0].html'), /only show pictures that were uploaded/);
  // New html from a bot is cleaned like anything else.
  assert.equal(good(doc([{ type: 'html', html: '<p onclick="x()">Hi</p><script>alert(1)</script><table><tr><td>A</td></tr></table>' }])).html!.includes('script'), false);
});

test('the guide for agents: its examples are real, and it lists what the code has', () => {
  const guide = readFileSync(new URL('../../docs/crm/NEWSLETTER-FOR-AGENTS.md', import.meta.url), 'utf8');
  const examples = [...guide.matchAll(/```json\n(\{\n {2}"version"[\s\S]*?)\n```/g)].map(found => JSON.parse(found[1]));
  assert.equal(examples.length, 2, 'two whole newsletters');
  assert.equal(examples[0].blocks[0].type, 'banner', 'the first one has a banner');
  for (const example of examples) {
    const read = good(example);
    assert.equal(sanitizeNewsletterHtml(read.html!), read.html);
    assert.deepEqual(parseBlocks(read.html!), read.blocks);
    assert.ok(read.preheader && read.subject);
  }
  assert.ok(examples.some(example => example.blocks.some((block: { type: string }) => block.type === 'image')));
  // The refusal shown in the guide is word for word what the server says.
  const shown = JSON.parse(/```json\n(\{\n {2}"error"[\s\S]*?)\n```/.exec(guide)![1]).error.problems as Problem[];
  const real = bad(doc([{ type: 'text', text: 'Hi' }, { type: 'image', imageId: IMAGE, alt: 'x', width: 900 }, { type: 'divider' }, { type: 'text', text: '<b>open' }]));
  assert.deepEqual(real, shown);
  // The schema file names the same kinds, fonts and limits.
  const schema = JSON.parse(readFileSync(new URL('../../docs/crm/api/newsletter-doc.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema.$defs.block.oneOf.map((row: { $ref: string }) => row.$ref.split('/').pop()), ['banner', 'heading', 'text', 'list', 'image', 'button', 'divider', 'spacer', 'html']);
  assert.deepEqual(schema.$defs.font.enum, Object.keys(NEWSLETTER_FONTS));
  assert.deepEqual(Object.keys(schema.properties), ['version', 'brand', 'subject', 'preheader', 'audience', 'blocks']);
  assert.equal(schema.properties.blocks.maxItems, DOC_LIMITS.blocks);
  assert.equal(schema.properties.subject.maxLength, DOC_LIMITS.subject);
  assert.equal(schema.properties.preheader.maxLength, DOC_LIMITS.preheader);
  assert.equal(schema.$defs.text.properties.text.maxLength, DOC_LIMITS.text);
  assert.equal(schema.$defs.heading.properties.text.maxLength, DOC_LIMITS.heading);
  assert.equal(schema.$defs.list.properties.items.maxItems, DOC_LIMITS.listItems);
  assert.equal(schema.$defs.button.properties.label.maxLength, DOC_LIMITS.buttonLabel);
  assert.equal(schema.$defs.image.properties.alt.maxLength, DOC_LIMITS.alt);
  for (const [kind, fields] of Object.entries({ banner: ['imageId', 'alt', 'link'], heading: ['level', 'text', 'align', 'font'], text: ['text', 'align', 'font'], list: ['style', 'items', 'font'], image: ['imageId', 'alt', 'width', 'align', 'link'], button: ['label', 'url', 'align'], divider: [], spacer: ['size'], html: ['html'] })) {
    assert.deepEqual(Object.keys(schema.$defs[kind].properties).filter(key => key !== 'type').sort(), [...fields].sort(), kind);
    // And the server refuses a field the schema does not have.
    assert.match(bad(doc([{ type: kind, nope: 1 }])).map(row => row.problem).join(' '), /block has no "nope"/, kind);
  }
  // Every limit and every code the guide names is one the code uses.
  for (const code of guide.matchAll(/\| \d{3} \| ([^|]+) \|/g)) {
    for (const name of code[1].matchAll(/`([a-z_]+)`/g)) {
      const sources = ['newsletter-bot.ts', 'newsletter-studio.ts', 'newsletter-doc.ts', 'email-pictures.ts', 'bot-auth.ts', 'photo-bytes.ts', '../worker/src/routes.ts'].map(file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')).join('\n');
      assert.ok(sources.includes(`'${name[1]}'`), name[1]);
    }
  }
});
