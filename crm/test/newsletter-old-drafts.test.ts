/**
 * Old newsletters stay as they are. Each one in the fixture was run through the studio as it was
 * before the new editor tools, and the marks below are of what it kept, showed and sent then.
 * A change that alters one saved draft, one preview or one sent email fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deliveredParts } from '../src/newsletter-render.ts';
import { sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { OLD_DRAFTS, OLD_DRAFT_PERSON, OLD_DRAFT_UNSUBSCRIBE } from './fixtures/newsletter-old-drafts.ts';

const mark = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Made with the code as it was on main before this work: [saved, sent html, sent text, preview html]. */
const BEFORE: Record<string, [string, string, string, string]> = {
  'the LVLUP starter': ['41f782aec0ea4de5', 'b54631586d1cc421', 'bbeb1ec6a832c130', '77475d2bbd2ec748'],
  'the Go Ninja starter': ['a6915e5d6c78ef0f', '9a676af90361f379', 'b043bf2dcdb26f04', 'd725fdadd35cb6aa'],
  'bold, italic, a list and a link, as the browser writes them': ['59d20c358fc3562d', '496e567c1313eed3', '4e0b29c0ed677a3d', '7d35178e893cb4b6'],
  'a picture from the Image button, made Medium and centered': ['bbe68182f44268d6', 'dfe46812b5164c84', '20c189b1b9b38360', '3dbab426c5970b35'],
  'centered and right text, a nested list, and spans the browser left behind': ['8ff3cc926bb65f02', '2cdcc34d43b37cab', '27e639b0013081be', '246313cbfb637392'],
  'a table and a rule typed in the HTML view': ['ac4b973684ea19e1', '423eb5636713913c', '81af314f3436ebc2', 'c3c522610a131a17'],
  'emoji typed on a phone': ['fd990438f859b051', 'cb4b3073d76c4ea4', 'daf33e8ad87fcda2', '47e4bc333bd52639'],
};

for (const draft of OLD_DRAFTS) {
  test(`an old newsletter is kept, shown and sent as before: ${draft.name}`, () => {
    const before = BEFORE[draft.name];
    assert.ok(before, 'every old draft has its marks');
    const saved = sanitizeNewsletterHtml(draft.html);
    assert.equal(mark(saved), before[0], 'what is saved');
    assert.equal(sanitizeNewsletterHtml(saved), saved, 'saving again changes nothing');
    const sent = deliveredParts({ brand: draft.brand, html: saved, person: OLD_DRAFT_PERSON, locationId: draft.locationId, unsubscribeUrl: OLD_DRAFT_UNSUBSCRIBE });
    assert.ok(sent);
    assert.equal(mark(sent!.html), before[1], 'the email as sent');
    assert.equal(mark(sent!.text), before[2], 'the plain text as sent');
    const shown = deliveredParts({ brand: draft.brand, html: saved, person: OLD_DRAFT_PERSON, locationId: draft.locationId, unsubscribeUrl: '#', preview: true, previewImages: {} });
    assert.equal(mark(shown!.html), before[3], 'the preview');
  });
}
