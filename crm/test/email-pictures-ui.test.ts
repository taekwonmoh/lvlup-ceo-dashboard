/** The composer side of pictures in emails: what is drawn, and what happens to them when Text is chosen. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { asInline, emailWithPictures } from '../src/email-pictures.ts';
import { renderStaffMessage } from '../src/message-merge.ts';

const read = (path: string) => readFileSync(new URL('../ui/' + path, import.meta.url), 'utf8');
const ctx = createContext({}) as any;
runInContext(read('email-pictures.js'), ctx);
const pics = ctx.CrmEmailPictures;
const ID = '33333333-3333-4333-8333-333333333333';
const MARK = `[picture:${ID}:360:Kicks & "pads"]`;

test('a picture is drawn from its mark, and nothing written by a person becomes part of the page', () => {
  const html = pics.html(`<b>Hi</b>\n${MARK}\nBye [picture] [picture:${ID}:9999:no]`, 'out_1" onerror="x');
  assert.equal(html, `&lt;b&gt;Hi&lt;/b&gt;\n<img class="ep-shown" data-ep="${ID}" data-ep-in="out_1&quot; onerror=&quot;x" alt="Kicks &amp; &quot;pads&quot;" width="360">\nBye [picture] [picture:${ID}:9999:no]`);
  assert.equal(pics.html('Plain <words>'), 'Plain &lt;words&gt;');
});

test('switching to Text leaves the pictures out and says so. Email brings them back.', () => {
  const ui: any = { msgBody: `Hi {first},\n${MARK}\nSee you.` };
  const full = ui.msgBody;
  assert.equal(pics.forChannel(ui, 'msgBody', true), 'Hi {first},\n\nSee you.');
  assert.match(pics.leftOut(ui, 'msgBody'), /Texts cannot have pictures\. Your picture is left out\. Switch to Email to send it\./);
  assert.equal(pics.forChannel(ui, 'msgBody', true), 'Hi {first},\n\nSee you.');
  assert.equal(pics.forChannel(ui, 'msgBody', false), full);
  assert.equal(pics.leftOut(ui, 'msgBody'), '');
  pics.forChannel(ui, 'msgBody', true);
  ui.msgBody = 'New words.';
  assert.equal(pics.forChannel(ui, 'msgBody', false), `New words.\n${MARK}\n`, 'the words changed, the picture is still there');
  pics.forChannel(ui, 'msgBody', true);
  ui.msgBody = ''; // sent as a text
  pics.forChannel(ui, 'msgBody', true);
  assert.equal(pics.forChannel(ui, 'msgBody', false), '');
});

test('every place staff write an email can take pictures, and a text cannot', () => {
  const staff = read('staff.js'), center = read('message-center.js');
  assert.match(staff, /id="msg-body" data-pictures="new-' \+ \(ui\.msgDraft \|\| 0\) \+ '" rows="6"/);
  assert.match(staff, /id="msg-body" rows="4" maxlength="480"/);
  assert.match(staff, /channel === 'sms' \? '' : ' data-pictures="' \+ esc\(ui\.thread\.draft\)/);
  assert.match(center, /sms \? '' : ' data-pictures="open-' \+ st\.open\.draft/);
  assert.equal(staff.match(/ui\.msgBody = '';/g)!.length, 1, 'a message is thrown away in one place, with its pictures: newMessage()');
  assert.equal(staff.match(/pictureWait\(\)\) return/g)!.length, 2);
  assert.match(center, /CrmEmailPictures\.busy\(\)/);
  assert.doesNotMatch(read('newsletter-studio.js'), /toBlob|new Image\(/, 'one copy of the picture code');
});

test('a description with a name in it stays short and whole, on the page and on the server', () => {
  runInContext(read('message-merge.js'), ctx);
  const about = '{first} and the whole Tuesday class at the end of the belt test, with everybody holding the new belt up high for you';
  const body = `Hi {first}!\n[picture:${ID}:360:${about}]\nBye {last}`;
  for (const render of [ctx.CrmMessageMerge.renderStaffMessage, renderStaffMessage]) {
    const out = render(body, { first: 'Bartholomew [Bart]', last: 'Sample' }).text;
    const found = /\n\[picture:[0-9a-f-]{36}:360:([^[\]\n]{0,120})\]\n/.exec(out);
    assert.ok(found, out);
    assert.match(found[1], /^Bartholomew \(Bart\) and the whole Tuesday class/);
    assert.match(out, /^Hi Bartholomew \[Bart\]!\n[^]*\nBye Sample$/);
    assert.deepEqual([...render(`[picture:${ID}:360:{first}]`, {}).missing], ['first'], 'a missing name still holds the email');
  }
  const mail = emailWithPictures(renderStaffMessage(body, { first: 'Bartholomew [Bart]', last: 'Sample' }).text, new Map([[ID, asInline({ id: ID, content_type: 'image/png', bytes: Buffer.from('x') })]]));
  assert.equal(mail.attachments.length, 1);
  assert.doesNotMatch(mail.html + mail.text, /\[picture:/);
});

test('a link ends where the address ends', () => {
  const html = (text: string) => emailWithPictures(text, new Map()).html;
  const url = 'https://lvlupma.com/book?a=1&b=2';
  const link = 'href="https://lvlupma.com/book?a=1&amp;b=2"';
  for (const [left, right] of [['"', '"'], ['<', '>'], ['(', ')'], ['[', ']'], ['“', '”'], ["'", "'"], ['', '.'], ['', ', and'], ['', '?'], ['(see ', ').']]) {
    const out = html(`Book at ${left}${url}${right}\nThanks`);
    assert.ok(out.includes(link), left + right + ' ' + out);
    assert.ok(out.includes('>https://lvlupma.com/book?a=1&amp;b=2</a>'), left + right + ' ' + out);
  }
  assert.ok(html('See https://en.example.test/wiki/Belt_(rank) today').includes('href="https://en.example.test/wiki/Belt_(rank)"'));
  assert.doesNotMatch(html('<a href="https://x.test">x</a> https://'), /<a href="https:\/\/x\.test"[^>]*>x</, 'what staff type is never code');
});
