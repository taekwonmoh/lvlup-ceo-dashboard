/** Private links are hidden from every staff read of a stored message. Invented links only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textShown, type Actor } from '../src/auth.ts';
import { hasPrivateLink, hidePrivateLinks, LINK_HIDDEN } from '../src/private-links.ts';

const CODE = 'q7Zk2mVx9LpR4tYw8NcB3hJd';
const SITE = 'https://staff.example.test';
const hidden = (start: string) => `${start} ${LINK_HIDDEN}`;

const PRIVATE: [string, string, string][] = [
  ['a card-update link', `${SITE}/crm/preview/card-update.html?t=${CODE}`, `${SITE}/crm/preview/card-update.html`],
  ['a card-rescue link', `${SITE}/crm/preview/card-rescue.html?t=${CODE}`, `${SITE}/crm/preview/card-rescue.html`],
  ['a split-payment setup link', `${SITE}/crm/preview/split-setup.html#t=${CODE}`, `${SITE}/crm/preview/split-setup.html`],
  ['an event pay link', `https://example.test/event-pay?code=${CODE}`, 'https://example.test/event-pay'],
  ['an event pay link with the code in the path', `https://example.test/pay/${CODE}`, 'https://example.test/pay'],
  ['a party host link', `https://ninja.example.test/party-host#${CODE}`, 'https://ninja.example.test/party-host'],
  ['a party host link with a short code', 'https://ninja.example.test/party-host/ab12cd', 'https://ninja.example.test/party-host'],
  ['a short party host link', 'https://ninja.example.test/h/k3x9pq', 'https://ninja.example.test/h'],
  ['a party guest link', 'https://ninja.example.test/party-rsvp#gst7ab', 'https://ninja.example.test/party-rsvp'],
  ['a short party guest link', 'https://ninja.example.test/p/zz81aa', 'https://ninja.example.test/p'],
  ['a camp private page', 'https://ninja.example.test/camp-spot#fam4519x', 'https://ninja.example.test/camp-spot'],
  ['a first class page', `https://example.test/my-class#t=${CODE}`, 'https://example.test/my-class'],
  ['a family calendar', `https://example.test/api/family-calendar/${CODE}.ics`, 'https://example.test/api/family-calendar'],
  ['a sign-in link', `https://signin.example.test/__/auth/action?apiKey=AIzaInventedKey000&mode=signIn&oobCode=${CODE}&continueUrl=https://example.test/app`, 'https://signin.example.test/__/auth/action'],
  ['a sign-in page with a token', `https://example.test/sign-in?token=${CODE}`, 'https://example.test/sign-in'],
  ['an unsubscribe link', `https://api.example.test/v1/unsubscribe?t=${CODE}`, 'https://api.example.test/v1/unsubscribe'],
  ['a link with no https in front', `staff.example.test/crm/preview/card-update.html?t=${CODE}`, 'staff.example.test/crm/preview/card-update.html'],
  ['a page nobody listed, with a token', `https://example.test/some/new-page?token=abc123`, 'https://example.test/some/new-page'],
  ['a page nobody listed, with a made-up code in the path', `https://example.test/x/${CODE}/open`, 'https://example.test/x'],
  ['a page nobody listed, with a made-up code after the #', `https://example.test/thing#${CODE}`, 'https://example.test/thing'],
];

for (const [name, link, start] of PRIVATE) {
  test(`${name} keeps its start and loses the rest`, () => {
    const shown = hidePrivateLinks(`Hi Lee, here it is: ${link}. Thank you!`);
    assert.equal(shown, `Hi Lee, here it is: ${hidden(start)}. Thank you!`);
    assert.doesNotMatch(shown, new RegExp(CODE));
    assert.equal(hasPrivateLink(link), true);
  });
}

test('a link stored without its site is hidden too', () => {
  assert.equal(hidePrivateLinks(`Open /crm/preview/card-rescue.html?t=${CODE} today`), `Open /crm/preview/card-rescue.html ${LINK_HIDDEN} today`);
});

test('two links, a link in brackets, and a link at the end of a line', () => {
  const words = `Card: (${SITE}/crm/preview/card-update.html?t=${CODE})\nShare: ${SITE}/crm/preview/split-setup.html#t=${CODE}`;
  assert.equal(hidePrivateLinks(words), `Card: (${hidden(SITE + '/crm/preview/card-update.html')})\nShare: ${hidden(SITE + '/crm/preview/split-setup.html')}`);
});

test('public links and plain words are left alone', () => {
  for (const words of [
    'See the schedule at https://example.test/schedule.',
    'Sign up: https://example.test/events/winter-camp',
    'Shop: https://staff.example.test/crm/preview/shop.html?school=waunakee&product=red-uniform',
    'Book here https://example.test/book?location=verona&utm_campaign=winter_camp_2027_early_price',
    'The sign-in page is https://example.test/sign-in',
    'Refer a friend with https://example.test/r/STONE5',
    'Class is at 5:30 p.m. on 12/24. Any questions? Reply here.',
    'Email lee.stone@example.test or call 608-555-0141.',
    'The price is $25.00 w/ a uniform.',
    'https://example.test/faq#frequently-asked-questions',
  ]) assert.equal(hidePrivateLinks(words), words, words);
});

test('every staff login reads the hidden form, an owner too, and a family keeps its own link', () => {
  const link = `${SITE}/crm/preview/card-update.html?t=${CODE}`;
  const words = `Update your card here: ${link}`;
  const login = (more: Record<string, unknown>) => ({ role: 'staff', email: 'kim@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999, ...more }) as unknown as Actor;
  const staff = [
    login({ role: 'admin', locationIds: [], canFinance: true }),
    login({ platformRole: 'owner' }), login({ platformRole: 'school_lead' }), login({ platformRole: 'front_desk' }),
    login({ platformRole: 'coach' }), login({ platformRole: 'ops' }), login({}),
  ];
  for (const actor of staff) {
    const shown = String(textShown(actor, 'waunakee', words));
    assert.equal(shown, `Update your card here: ${hidden(SITE + '/crm/preview/card-update.html')}`, String(actor.platformRole || actor.role));
  }
  assert.equal(textShown(login({ role: 'guardian', locationIds: [], familyIds: ['f1'] }), 'waunakee', words), words);
  // A staff person looking at the members site as a parent is still staff.
  assert.doesNotMatch(String(textShown(login({ role: 'guardian', locationIds: [], familyIds: ['f1'], viewAs: { name: 'Lee', staffEmail: 'kim@example.test' } }), 'waunakee', words)), new RegExp(CODE));
  // The amount rule still runs after it.
  assert.equal(textShown(login({ platformRole: 'coach', moneySchools: [] }), 'waunakee', `You owe $25.00. Pay at ${link}`), `You owe [amount hidden]. Pay at ${hidden(SITE + '/crm/preview/card-update.html')}`);
  assert.equal(textShown(staff[0], 'waunakee', null), null);
});
