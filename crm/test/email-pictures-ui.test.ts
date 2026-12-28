/** The composer side of pictures in emails: what is drawn, and what happens to them when Text is chosen. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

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
  assert.match(staff, /id="msg-body" data-pictures rows="6"/);
  assert.match(staff, /id="msg-body" rows="4" maxlength="480"/);
  assert.match(staff, /channel === 'sms' \? '' : ' data-pictures'/);
  assert.match(center, /sms \? '' : ' data-pictures'/);
  assert.equal(staff.match(/pictureWait\(\)\) return/g)!.length, 2);
  assert.match(center, /CrmEmailPictures\.busy\(\)/);
  assert.doesNotMatch(read('newsletter-studio.js'), /toBlob|new Image\(/, 'one copy of the picture code');
});
