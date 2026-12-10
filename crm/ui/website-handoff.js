/* Public pages the websites can switch to. Flags stay off, so these pages
   describe the CRM destination and do not submit a payment or a roster. */
(function (root) {
  var HOURS = {
    monThu: '2:00–8:30 PM',
    friWaunakee: '3:00–7:30 PM',
    friOther: 'Closed',
    satOpen: '9:00 AM–1:00 PM',
    satDeforest: 'Closed',
    sun: 'Closed',
  };
  var ADDRESS = {
    waunakee: 'Waunakee, WI',
    eastmad: 'Madison, WI 53718',
    verona: 'Verona, WI',
    deforest: 'DeForest, WI',
    goninjaW: 'Waunakee, WI',
    goninjaV: 'Verona, WI',
  };
  var LABEL = {
    waunakee: 'LVLUP Waunakee',
    eastmad: 'LVLUP East Madison',
    verona: 'LVLUP Verona',
    deforest: 'LVLUP DeForest',
    goninjaW: 'Go Ninja Waunakee',
    goninjaV: 'Go Ninja Verona',
  };
  var ALIAS = { eastmadison: 'eastmad', 'east-madison': 'eastmad', goninjaw: 'goninjaW', goninjav: 'goninjaV' };

  function params() {
    try { return new URLSearchParams(root.location.search); }
    catch (err) { return new URLSearchParams(); }
  }

  function school() {
    var raw = (params().get('school') || 'waunakee').toLowerCase().replace(/\s+/g, '');
    return ALIAS[raw] || raw;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function hoursBlock(id) {
    var fri = id === 'waunakee' ? HOURS.friWaunakee : HOURS.friOther;
    var sat = id === 'deforest' ? HOURS.satDeforest : HOURS.satOpen;
    return '<ul class="wh-hours"><li>Mon–Thu ' + HOURS.monThu + '</li><li>Fri ' + fri + '</li><li>Sat ' + sat + '</li><li>Sun ' + HOURS.sun + '</li></ul>';
  }

  function shell(title, inner) {
    var id = school();
    var name = LABEL[id] || 'Choose a school';
    var address = ADDRESS[id] || '';
    return '<p class="wh-flag">This page stays dark until its CRM flag is turned on.</p>'
      + '<h1>' + esc(title) + '</h1>'
      + (name ? '<p class="wh-school">' + esc(name) + (address ? ' · ' + esc(address) : '') + '</p>' : '')
      + inner;
  }

  function schedule(print) {
    return shell(print ? 'Printed schedule' : 'Class schedule',
      hoursBlock(school())
      + '<p>The class list is not published on this page yet. '
      + (print ? 'Printing uses the same week once PUBLIC_PRINT_SCHEDULE_ENABLED is on.' : 'The public grid turns on with PUBLIC_SCHEDULE_ENABLED.')
      + '</p>');
  }

  function shop() {
    return shell('Shop',
      '<ul><li>White belt uniform</li><li>Training pads</li><li>Water bottle</li></ul>'
      + '<p>Checkout uses Authorize.net in sandbox mode only, and only after PUBLIC_SHOP_ENABLED is on.</p>'
      + '<button type="button" disabled>Checkout is off</button>');
  }

  function prepaid() {
    return shell('Prepaid passes',
      '<p>2027 tuition includes all belt tests.</p>'
      + '<p>Buy buttons stay off while PUBLIC_SHOP_ENABLED is off. A purchase posts to the Authorize.net sandbox, not a live merchant.</p>'
      + '<button type="button" disabled>Purchase is off</button>');
  }

  function party() {
    var gym = params().get('gym') || 'D8gKq';
    var price = gym === 'leQdd' ? '$279' : '$299';
    var id = gym === 'leQdd' ? 'goninjaV' : 'goninjaW';
    return '<p class="wh-flag">PUBLIC_PARTY_WIDGET_ENABLED is off.</p>'
      + '<h1>' + esc(LABEL[id]) + ' birthday party</h1>'
      + '<p>' + esc(ADDRESS[id]) + '</p>'
      + '<p class="wh-price">' + price + '</p>'
      + '<p>Gym ' + esc(gym) + '. Booking stays on the CRM party page once the flag is on.</p>'
      + '<button type="button" disabled>Booking is off</button>';
  }

  function session() {
    var id = params().get('s') || '';
    return shell('Event registration',
      '<p>Session ' + esc(id || 'id') + ' resolves through GET /v1/public/sessions/' + esc(id || '{id}') + ' to an /events/{slug} page.</p>'
      + '<p>Registration stays off while PUBLIC_SESSION_LINKS_ENABLED is off.</p>');
  }

  function contact() {
    return shell('Contact the school',
      '<form id="contact">'
      + '<label>Name <input name="name" autocomplete="name" required></label>'
      + '<label>Email <input name="email" type="email" autocomplete="email" required></label>'
      + '<label>Message <textarea name="message" required></textarea></label>'
      + '<button type="submit">Send</button></form>'
      + '<p id="contact-note">PUBLIC_CONTACT_ENABLED is off, so this form does not send yet.</p>');
  }

  function roster() {
    return shell('Roster feed',
      '<p>Zapier and the website roster import post to POST /v1/integrations/roster-feed with the header x-roster-feed-token.</p>'
      + '<p>ROSTER_FEED_ENABLED is off. This page does not accept a file.</p>');
  }

  function finance() {
    return shell('Finance snapshot',
      '<p>Finance staff read GET /v1/finance/snapshot. Amounts stay empty while FINANCE_SNAPSHOT_ENABLED is off.</p>'
      + '<p>This page does not show GymDesk revenue.</p>');
  }

  function login() {
    var id = school();
    if (id !== 'goninjaW' && id !== 'goninjaV') id = 'goninjaW';
    return '<p class="wh-flag">GONINJA_MEMBER_LOGIN_ENABLED is off.</p>'
      + '<h1>Member login</h1><p>' + esc(LABEL[id]) + ' · ' + esc(ADDRESS[id]) + '</p>'
      + '<form id="login"><label>Email <input name="email" type="email" autocomplete="username" required></label>'
      + '<button type="submit">Email me a code</button></form>'
      + '<p id="login-note">Sandbox login does not send mail, and it does not start until the flag is on.</p>';
  }

  function playbook() {
    return shell('Party roster',
      '<p>The playbook line stays blank while PARTY_PLAYBOOK_ROSTER_ENABLED is off.</p>'
      + '<p id="roster-line"></p>');
  }

  var PAGES = {
    schedule: function () { return schedule(false); },
    print: function () { return schedule(true); },
    shop: shop,
    prepaid: prepaid,
    party: party,
    session: session,
    contact: contact,
    roster: roster,
    finance: finance,
    login: login,
    playbook: playbook,
  };

  function mount() {
    var node = root.document && root.document.getElementById('app');
    if (!node) return;
    var page = node.getAttribute('data-page') || 'schedule';
    var render = PAGES[page] || PAGES.schedule;
    node.innerHTML = render();
    var form = root.document.getElementById('contact') || root.document.getElementById('login');
    if (form) form.addEventListener('submit', function (event) {
      event.preventDefault();
      var note = root.document.getElementById('contact-note') || root.document.getElementById('login-note');
      if (note) note.textContent = 'Nothing was sent. The flag for this form is still off.';
    });
  }

  if (root.document && root.document.readyState !== 'loading') mount();
  else if (root.document) root.document.addEventListener('DOMContentLoaded', mount);
  root.CrmWebsiteHandoff = { mount: mount, ADDRESS: ADDRESS, HOURS: HOURS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
