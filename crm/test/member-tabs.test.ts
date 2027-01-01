import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, '../..');

function read(path: string) {
  return readFileSync(join(repo, path), 'utf8');
}

test('member tab bar is fixed, labeled, and clear of the home indicator', () => {
  const html = read('crm/preview/member.html');
  const css = read('crm/ui/member.css');
  const js = read('crm/ui/member.js');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /member\.css/);
  assert.match(css, /position:\s*fixed/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /padding-bottom:\s*calc\(128px \+ env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /min-height:\s*48px/);
  assert.match(css, /min-width:\s*44px/);
  assert.match(js, /class="bottom member-tabs"/);
  assert.match(js, /aria-label="Member"/);
  for (const label of ['Home', 'Classes', 'Events', 'Progress', 'More']) {
    assert.match(js, new RegExp("'" + label + "'"));
  }
  assert.equal(/tel:/i.test(html + css + js), false);
  assert.equal(/sms:/i.test(html + css + js), false);
});

function memory() {
  const bag = new Map<string, string>();
  return {
    getItem(key: string) { return bag.has(key) ? bag.get(key)! : null; },
    setItem(key: string, value: string) { bag.set(key, String(value)); },
    removeItem(key: string) { bag.delete(key); },
  };
}

function boot(hash: string, saved?: unknown) {
  const listeners: Record<string, Array<() => void>> = {};
  let current = hash;
  const store = memory();
  if (saved != null) store.setItem('lvlupCrmPreviewV1', JSON.stringify(saved));
  const app = {
    innerHTML: '',
    addEventListener(type: string, fn: () => void) {
      (listeners['app:' + type] = listeners['app:' + type] || []).push(fn);
    },
  };
  const document = {
    getElementById(id: string) { return id === 'app' ? app : null; },
    addEventListener() {},
  };
  const location = {
    pathname: '/crm/preview/member.html',
    search: '',
    get hash() { return current; },
    set hash(value: string) {
      const next = value.charAt(0) === '#' ? value : '#' + value;
      if (next === current) return;
      current = next;
      (listeners.hashchange || []).forEach((fn) => fn());
    },
  };
  const history = {
    replaceState(_state: unknown, _title: string, url: string) {
      const at = String(url).indexOf('#');
      current = at >= 0 ? String(url).slice(at) : '';
    },
    pushState() {},
  };
  const context: Record<string, unknown> = {
    console,
    URLSearchParams,
    document,
    location,
    history,
    localStorage: store,
    sessionStorage: memory(),
  };
  context.window = context;
  context.globalThis = context;
  context.addEventListener = (type: string, fn: () => void) => {
    (listeners[type] = listeners[type] || []).push(fn);
  };
  vm.runInNewContext(
    ['crm/ui/cycles.js', 'crm/ui/rules.js', 'crm/ui/preview-data.js', 'crm/ui/portal.js', 'crm/ui/belt-frame.js', 'crm/ui/member.js']
      .map((path) => read(path))
      .join('\n'),
    context,
    { filename: 'member-preview.js' },
  );
  return {
    app,
    location,
    click(tab: string) {
      this.act('tab', { 'data-tab': tab });
    },
    act(name: string, attrs: Record<string, string> = {}) {
      const el = {
        getAttribute(key: string) {
          if (key === 'data-act') return name;
          return attrs[key] || null;
        },
        closest() { return el; },
      };
      (listeners['app:click'] || []).forEach((fn) => {
        (fn as unknown as (event: { target: typeof el }) => void)({ target: el });
      });
    },
    back(next: string) {
      current = next;
      (listeners.hashchange || []).forEach((fn) => fn());
    },
  };
}

function activeLabel(html: string) {
  const match = html.match(/<button type="button" class="navbtn on"[^>]*data-tab="([^"]+)"/);
  return match ? match[1] : '';
}

test('deep links and the back button keep the member tab in sync', () => {
  const home = boot('');
  assert.equal(home.location.hash, '#home');
  assert.match(home.app.innerHTML, /class="bottom member-tabs"/);
  assert.equal(activeLabel(home.app.innerHTML), 'home');
  assert.match(home.app.innerHTML, />Home</);
  assert.match(home.app.innerHTML, />Classes</);
  assert.match(home.app.innerHTML, />Events</);
  assert.match(home.app.innerHTML, />Progress</);
  assert.match(home.app.innerHTML, />More</);

  home.click('events');
  assert.equal(home.location.hash, '#events');
  assert.equal(activeLabel(home.app.innerHTML), 'events');
  assert.match(home.app.innerHTML, /<h1>Events<\/h1>/);

  home.click('profile');
  assert.equal(home.location.hash, '#profile');
  assert.equal(activeLabel(home.app.innerHTML), 'profile');
  assert.match(home.app.innerHTML, /<h1>(My family|[^<]*progress)<\/h1>/); // students lead with their progress, parents with "My family"

  home.back('#events');
  assert.equal(activeLabel(home.app.innerHTML), 'events');

  home.back('#home');
  assert.equal(activeLabel(home.app.innerHTML), 'home');

  const shop = boot('#shop');
  assert.equal(shop.location.hash, '#shop');
  assert.equal(activeLabel(shop.app.innerHTML), 'more');
  assert.match(shop.app.innerHTML, /<h1>Pro Shop<\/h1>/);

  shop.click('classes');
  assert.equal(shop.location.hash, '#classes');
  assert.equal(activeLabel(shop.app.innerHTML), 'classes');
  assert.match(shop.app.innerHTML, /<h1>Classes<\/h1>/);

  shop.click('more');
  assert.match(shop.app.innerHTML, /<h2>More<\/h2>/);
  assert.equal(activeLabel(shop.app.innerHTML), 'more');
  assert.equal(shop.location.hash, '#classes');

  shop.click('shop');
  assert.equal(shop.location.hash, '#shop');
  assert.equal(activeLabel(shop.app.innerHTML), 'more');
  assert.doesNotMatch(shop.app.innerHTML, /<h2>More<\/h2>/);
});

test('member messages do not offer staff quick replies', () => {
  const page = boot('#messages');
  assert.match(page.app.innerHTML, /<h1>Messages<\/h1>/);
  assert.equal(page.app.innerHTML.includes('data-act="template"'), false);
  assert.equal(page.app.innerHTML.includes('Class reminder'), false);
  assert.equal(page.app.innerHTML.includes('Pickup ready'), false);
  assert.equal(page.app.innerHTML.includes('Trial thanks'), false);
});

test('member events stay in date order', () => {
  const page = boot('#events');
  const html = page.app.innerHTML;
  const titles = [...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map((match) => match[1]);
  const camp = titles.indexOf('Summer Camp');
  const night = titles.findIndex((title) => title.includes('Parents'));
  assert.ok(night >= 0 && camp > night, titles.join(' | '));
});

test('member home shows upcoming event banners and a tap opens Register', () => {
  const stale = {
    personId: 'riley',
    extraEvents: [
      { id: 'extra-clinic', title: 'Sample Weekend', type: 'Clinic', date: '2027-03-01', time: '10:00', locationId: 'waunakee', blurb: 'A sample clinic.' },
    ],
    eventSignups: [],
  };
  const home = boot('', stale);
  const html = home.app.innerHTML;
  assert.match(html, /class="event-strip member-events"/);
  assert.match(html, /class="event-scroll"/);
  assert.match(html, /scroll-snap|event-banner/);
  assert.match(html, /event-banner-img/);
  assert.match(html, /images\/event-banners\/summer-camp\.svg/);
  assert.match(html, /Summer Camp/);
  assert.match(html, /Sample Weekend/);
  assert.match(html, /images\/event-banners\/clinic\.svg/);
  assert.match(html, /lvlup-logo-white\.png/);
  assert.match(html, /class="bottom member-tabs"/);
  assert.equal(html.includes('tel:'), false);
  assert.equal(html.includes('sms:'), false);
  const id = html.match(/data-act="event-open" data-id="(gnw-summer-camp)"/);
  assert.ok(id);
  home.act('event-open', { 'data-id': 'gnw-summer-camp' });
  assert.equal(home.location.hash, '#events');
  assert.equal(activeLabel(home.app.innerHTML), 'events');
  assert.match(home.app.innerHTML, /id="event-gnw-summer-camp"/);
  assert.match(home.app.innerHTML, /images\/event-banners\/summer-camp\.svg/);
  assert.match(home.app.innerHTML, />Register(?: \(\d+\))?</);
  assert.match(home.app.innerHTML, /class="bottom member-tabs"/);
  assert.equal(home.app.innerHTML.includes('tel:'), false);
});
