/* Which side of the CRM is on the screen: LVLUP, Go Ninja, or both.
 * One table holds the Go Ninja menus and the pages that side may open. Everything here is off
 * until /v1/staff/me answers with `sides`. Without that key the page is the CRM as it was. */
(function (root) {
  var KEY = 'lvlupStaffSide';
  var NAMES = { goninjaW: 'Waunakee', goninjaV: 'Verona', waunakee: 'Waunakee', verona: 'Verona', eastmad: 'East Madison', deforest: 'DeForest' };
  var HOME = { goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'] };
  var TITLE = { goninja: 'Go Ninja', lvlup: 'LVLUP', both: 'Both' };
  /** Ids that start like this keep their text and their cursor over a redraw. */
  var OURS = /^(sd|gh|ak|cd|gk|gb|gc)-/;

  /* ---- the one table ----
   * where: r = rail, b = phone bar, m = More, f = Find. need: a list in `sides` that may not be empty. */
  var MENU = [
    { id: 'today', group: 'Desk', title: 'Today', icon: 'home', tab: 'today', hash: '#today', where: 'rbf', hint: 'Who comes today, and what needs a look' },
    { id: 'clock', group: 'Desk', title: 'Clock in or out', short: 'Clock', icon: 'clock', where: 'rm' },
    { id: 'parties', group: 'Programs', title: 'Parties', icon: 'cake', act: 'party-list', hash: '#parties', where: 'rbf', hint: 'Birthday parties and their times' },
    { id: 'afterschool', group: 'Programs', title: 'After School', icon: 'kids', tab: 'afterschool', hash: '#afterschool', where: 'rbf', need: 'afterSchool', hint: 'Check in, and picked up by whom' },
    { id: 'camps', group: 'Programs', title: 'Camps', icon: 'tent', tab: 'camps', hash: '#camps', where: 'rmf', need: 'camps', hint: 'Camp weeks and no-school days, with the number of spots' },
    { id: 'nights', group: 'Programs', title: 'Parent Night Out', short: 'Night Out', icon: 'moon', tab: 'nights', hash: '#nights', where: 'rmf', need: 'camps', hint: 'The next nights, with the number of spots' },
    { id: 'academy', group: 'Programs', title: 'Movement Academy', short: 'Academy', icon: 'lessons', tab: 'academy', hash: '#academy', where: 'rmf', need: 'camps', hint: 'The weekly classes, with the number of spots' },
    { id: 'inbox', group: 'Families and money', title: 'Messages', icon: 'message', tab: 'inbox', hash: '#messages', where: 'rbf', hint: 'Every text and email, in and out' },
    { id: 'pos', group: 'Families and money', title: 'Shop', icon: 'bag', tab: 'pos', hash: '#pos', where: 'rmf', hint: 'Sell an item or another charge' },
    { id: 'money', group: 'Families and money', title: 'Billing', icon: 'billing', tab: 'money', hash: '#billing', where: 'rmf', hint: 'Payments and balances' },
    // Only while its switch is on (tabAllowed in staff.js).
    { id: 'prices', group: 'Families and money', title: 'Price sheet', short: 'Prices', icon: 'tag', tab: 'prices', hash: '#prices', where: 'rmf', hint: 'What everything costs' },
    { id: 'floor', group: 'Families and money', title: 'Failed payments', short: 'Failed', icon: 'alert', act: 'cmd-go', tab: 'floor', hash: '#failed-payments', floor: '#failed-payments', right: 'billing', where: 'rmf', hint: 'Declined payments' },
    { id: 'leads', group: 'More', title: 'Leads', icon: 'leads', act: 'member-stage', hash: '#leads', where: 'mf', hint: 'New families who asked about a program' },
    { id: 'waivers', group: 'More', title: 'Waivers', icon: 'check', tab: 'waivers', hash: '#waivers', where: 'mf', hint: 'Who signed, and who did not' },
    { id: 'settings', group: 'More', title: 'Settings', icon: 'grid', act: 'people-view', hash: '#settings', where: 'mf', hint: 'Staff access and the locations' },
    // Not in a menu, but Find opens them: a student's page needs the first, a new event needs the second.
    { id: 'people', title: 'Members', tab: 'people', hash: '#members', where: 'f', hint: 'Go Ninja students and families' },
    { id: 'events', title: 'Events', tab: 'events', hash: '#events', where: 'f', hint: 'Go Ninja events' },
  ];
  /** Pages with one bank account, one list, or one price. They need one location first. */
  var ONE_PLACE = { pos: 'The shop', money: 'Billing', floor: 'Failed payments', waivers: 'Waivers', leads: 'Leads' };
  /** Pages of one side only. Any page not named here opens on both sides. */
  var ONLY = { radar: 'lvlup', referrals: 'lvlup', memberships: 'lvlup', 'private-lessons': 'lvlup', schedule: 'lvlup', studio: 'lvlup', parties: 'goninja', afterschool: 'goninja', camps: 'goninja', nights: 'goninja', academy: 'goninja' };

  var NEW_TABS = ['afterschool', 'camps', 'nights', 'academy'];

  var host = null;
  var known = null;     // `sides` from the server
  var answered = false; // the login answered, with or without `sides`
  var failed = false;   // the login did not load
  var side = 'both';
  var picked = { goninja: 'all', lvlup: '' };
  var before = null;    // { scope, school } as it was in Both
  var openAt = '';      // where the list of sides is open
  var focusId = '';
  var focusStill = false;
  var focusAt = 0;

  /* ---- what the device remembers ---- */
  function recall() {
    try {
      var row = JSON.parse(root.localStorage.getItem(KEY) || 'null');
      return row && (row.side === 'goninja' || row.side === 'lvlup' || row.side === 'both') ? row : null;
    } catch (err) { return null; }
  }
  function remember() {
    try { root.localStorage.setItem(KEY, JSON.stringify({ side: side, goninja: picked.goninja, lvlup: picked.lvlup, was: before })); } catch (err) { /* private mode */ }
  }
  function forget() { try { root.localStorage.removeItem(KEY); } catch (err) { /* private mode */ } }

  function store() { return host ? host.store() : {}; }
  function listOf(which) { return (known ? known[which] : HOME[which]) || []; }
  function has(which) { return !!known && (known.list || []).indexOf(which) >= 0; }

  /* ---- the side and its location ---- */
  function now() { return side; }
  function waiting() { return side !== 'both' && !known; }
  function scope() {
    if (side === 'both') return store().schoolScope || 'all';
    var list = listOf(side);
    if (list.indexOf(picked[side]) >= 0) return picked[side];
    if (side === 'goninja' && list.length > 1) return 'all';
    return list[0] || '';
  }
  /** One location, always: the chosen one, or the first of the side. It decides the bank account. */
  function place() { var id = scope(); return id === 'all' ? listOf(side)[0] : id; }
  function name(id) { return NAMES[id] || (root.CrmUi && root.CrmUi.school ? root.CrmUi.school(id).name : id); }
  function schools(options) {
    if (side === 'both') return options;
    var rows = listOf(side).map(function (id) { return { id: id, name: name(id), brand: side }; });
    return side === 'goninja' && rows.length > 1 ? [{ id: 'all', name: 'Both locations', brand: 'all' }].concat(rows) : rows;
  }
  function holds(locationId) { return side === 'both' || listOf(side).indexOf(locationId) >= 0; }
  function query() { return side === 'both' ? [] : ['side=' + side]; }
  /** The locations on the screen. */
  function here() { var id = scope(); return id === 'all' ? listOf(side).slice() : [id].filter(Boolean); }

  function paint() {
    var doc = root.document && root.document.documentElement;
    if (!doc || !doc.setAttribute) return;
    var red = side === 'goninja' && (!host || host.signedIn());
    if (red) doc.setAttribute('data-side', 'goninja');
    else if (doc.removeAttribute && doc.getAttribute('data-side')) doc.removeAttribute('data-side');
  }

  /** The page reads the location from here before each draw, so another tab cannot move it. */
  function hold() {
    if (!host || side === 'both') return;
    var bag = store();
    bag.schoolScope = scope();
    if (place()) bag.staffSchool = place();
    host.ui.listScope = host.ui.growthScope = bag.schoolScope;
  }
  function resetPages() {
    ['CrmGoNinjaHome', 'CrmAfterSchoolSpots', 'CrmAfterSchool', 'CrmCampsDesk', 'CrmGnKid', 'CrmGnBooking', 'CrmGnCaller'].forEach(function (key) { if (root[key] && root[key].reset) root[key].reset(); });
    // The register keeps the location of the last sale. That location decides which bank account gets the money.
    clearShop();
  }
  function clearShop() {
    if (root.CrmPosDesk && root.CrmPosDesk.handle) root.CrmPosDesk.handle('pos-school', { getAttribute: function () { return ''; } }, { schoolId: scope, live: true });
  }
  /** The register, unless it still holds a location of the other side. `draw` returns its page. */
  function shopHtml(draw, ctx) {
    var html = draw();
    if (side === 'both') return html;
    var other = function () { var at = /data-act="pos-school" data-id="([^"]+)" aria-pressed="true"/.exec(html); return at && !holds(at[1]) ? at[1] : ''; };
    if (!other()) return html;
    clearShop();
    html = draw();
    return !other() ? html : '<div class="sd-ask" role="alert"><h1>A sale is not finished</h1><p>A sale at ' + ctx.esc(name(other())) + ' (' + TITLE[side === 'goninja' ? 'lvlup' : 'goninja'] + ') has no answer yet. Go back to that side and finish it first.</p></div>';
  }

  /** Moves the page to a side. Returns false when it is already there or this login does not have it. */
  function move(next) {
    if (next === side || (known && !has(next))) return false;
    var bag = store();
    if (side === 'both') before = { scope: bag.schoolScope || 'all', school: bag.staffSchool || '' };
    side = next;
    if (side === 'both') {
      bag.schoolScope = (before && before.scope) || 'all';
      if (before && before.school) bag.staffSchool = before.school;
      host.ui.listScope = host.ui.growthScope = bag.schoolScope;
      before = null;
    } else hold();
    remember();
    paint();
    resetPages();
    return true;
  }

  function set(next) {
    openAt = '';
    if (!move(next)) { host.render(); return false; }
    host.open({ id: 'today', tab: 'today', hash: '#today' });
    host.moved();
    return true;
  }

  /** Choose a location on this side. Saved on this device only. */
  function pick(id) {
    if (side === 'both') return id;
    var ok = schools([]).some(function (row) { return row.id === id; });
    if (ok) picked[side] = id;
    hold();
    remember();
    resetPages();
    return scope();
  }

  /** Goes to one location, on whichever side it is. */
  function to(id) {
    var owner = HOME.goninja.indexOf(id) >= 0 ? 'goninja' : 'lvlup';
    if (side !== 'both' && !holds(id)) move(owner);
    if (holds(id)) pick(id);
  }

  /** `list` is `sides` from /v1/staff/me. Returns true when the lists must be asked for (again). */
  function learn(list) {
    var held = waiting();
    failed = false;
    answered = true;
    if (!list || !(list.list || []).length) {
      known = null;
      if (side === 'both') { if (recall()) forget(); return false; }
      known = { list: ['both'] };
      move('both');
      known = null;
      forget();
      return true;
    }
    known = list;
    var saved = recall();
    var want = saved && has(saved.side) ? saved.side : has(side) && side !== 'both' ? side : has(list.start) ? list.start : list.list[0];
    var changed = move(want);
    hold();
    remember();
    paint();
    return held || changed;
  }
  /** /v1/staff/me did not answer. Only matters while a side, or one of its pages, waits for it. */
  function lost() { failed = !answered; }

  function use(options) {
    host = options;
    if (host.steps && root.addEventListener) { root.addEventListener('popstate', onBack); root.addEventListener('hashchange', onHash); }
    var saved = recall();
    if (!saved) return;
    picked.goninja = saved.goninja || 'all';
    picked.lvlup = saved.lvlup || '';
    before = saved.was || null;
    side = saved.side;
    if (!host.signedIn()) return;
    hold();
    paint();
  }

  /* ---- which page is this ---- */
  function pageOf(ui) {
    if (ui.waiverScreen) return 'waivers';
    if (ui.tab === 'today') return ui.partyScreen ? 'parties' : 'today';
    if (ui.tab !== 'people') return ui.tab;
    if (ui.peopleView === 'pipeline') return 'leads';
    if (ui.peopleView === 'settings') return 'settings';
    return !ui.peopleView || ['members', 'audience'].indexOf(ui.peopleView) >= 0 ? 'people' : 'studio';
  }

  /** A saved link to a page of the other side moves the side. Without that side, it opens Today. */
  function settle(ui) {
    if (!host) return;
    if (!host.signedIn()) { known = null; answered = failed = false; openAt = ''; paint(); return; }
    var page = pageOf(ui);
    if (side === 'both' || !known) {
      // After School, camps, nights and classes are only on the Go Ninja side.
      if (NEW_TABS.indexOf(page) >= 0 && answered) { if (has('goninja') && move('goninja')) host.moved(true); else if (!known || !has('goninja')) toToday(ui); }
      if (side === 'both' || !known) { paint(); hold(); return; }
    }
    // After School and camps can be off for this login or this location.
    var row = MENU.filter(function (one) { return one.id === page; })[0];
    if (side === 'goninja' && row && row.need && !(known[row.need] || []).length) toToday(ui);
    var owner = ONLY[page];
    if (side === 'goninja' && page === 'leads' && ['leads', 'trials'].indexOf(ui.pipelineBucket || 'leads') < 0) owner = 'lvlup';
    if (owner && owner !== side) {
      // The party board may hold a payment with no answer. It opens whatever side was used last.
      if (has(owner)) { if (move(owner)) host.moved(true); }
      else if (page !== 'parties') toToday(ui);
    }
    hold();
    paint();
  }
  function toToday(ui) {
    ui.tab = 'today';
    ui.partyScreen = '';
    ui.gnOpen = '';
    if (host.link) host.link('#today');
  }

  /* ---- drawing ---- */
  function arrows() { return '<svg class="ico sd-arrows" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 9 4-4 4 4M8 15l4 4 4-4"/></svg>'; }
  function mark(which) {
    // Every place the switch is drawn is white, so both are the logos made for a light page: the whole
    // LVLUP wordmark in blue, and the Go Ninja logo with GO in black. The white Go Ninja logo showed only NINJA.
    if (which === 'goninja') return '<img class="sd-logo go" src="../../images/goninja-logo.png" alt="">';
    if (which === 'lvlup') return '<img class="sd-logo lv" src="../../images/lvlup-wordmark.png" alt="">';
    return '<span class="sd-all">All ' + (listOf('lvlup').length + listOf('goninja').length) + '</span>';
  }
  /** Both logos side by side, LVLUP then Go Ninja, on a phone too. */
  function bothMarks(where) {
    return '<span class="sd-pair">' + mark('lvlup') + mark('goninja') + '</span>';
  }
  function about(which) {
    if (which === 'goninja') return listOf('goninja').map(name).join(' and ');
    if (which === 'lvlup') { var n = listOf('lvlup').length; return n === 1 ? name(listOf('lvlup')[0]) : n + ' schools'; }
    return 'Money for all ' + ({ 5: 'five', 6: 'six' }[listOf('lvlup').length + listOf('goninja').length] || '') + ' locations. Owners only';
  }
  function choices(ctx, where) {
    return (known.list || []).slice().sort(function (a, b) { return ['lvlup', 'goninja', 'both'].indexOf(a) - ['lvlup', 'goninja', 'both'].indexOf(b); }).map(function (which) {
      var on = which === side;
      var unread = ctx.unreadOf ? ctx.unreadOf(which) : 0;
      return '<button type="button" id="sd-' + where + '-' + which + '" class="sd-choice' + (on ? ' on' : '') + '" data-act="sd-set" data-side="' + which + '"' + (on ? ' aria-current="true"' : '') + '>' +
        '<span class="sd-tile ' + which + '">' + mark(which) + '</span><span class="sd-words"><strong>' + TITLE[which] + '</strong><span>' + ctx.esc(about(which)) + '</span></span>' +
        (unread && !on ? '<span class="nav-badge" aria-label="' + unread + ' messages to answer">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
        (on ? ctx.icon('check') : '') + '</button>';
    }).join('');
  }

  /** The logo button and its list. Empty for a login with one side. */
  function switcherHtml(ctx, where) {
    if (!known) return side === 'goninja' ? '<div class="sd-switch sd-' + where + '"><span class="sd-now sd-still" role="img" aria-label="Go Ninja">' + mark('goninja') + '</span></div>' : '';
    if ((known.list || []).length < 2) return side === 'goninja' && where !== 'more' ? '<div class="sd-switch sd-' + where + '"><span class="sd-now sd-still" role="img" aria-label="Go Ninja">' + mark('goninja') + '</span></div>' : '';
    if (where === 'more') return '<div class="sd-switch sd-more" role="group" aria-label="Choose a side"><p class="rail-label">LVLUP or Go Ninja</p>' + choices(ctx, where) + '</div>';
    var open = openAt === where;
    return '<div class="sd-switch sd-' + where + '"><button type="button" id="sd-btn-' + where + '" class="sd-now ' + side + '" data-act="sd-menu" data-where="' + where + '" aria-expanded="' + open + '" aria-label="' + TITLE[side] + '. Change to another side">' +
      (side === 'both' ? bothMarks(where) : mark(side)) + arrows() + '</button>' +
      (open ? '<div class="sd-list" role="group" aria-label="Choose a side">' + choices(ctx, where) + '</div>' : '') + '</div>';
  }

  function rows(ctx, letter) {
    return MENU.filter(function (row) {
      if (row.where.indexOf(letter) < 0) return false;
      if (row.need && known && !(known[row.need] || []).length) return false;
      if (row.id === 'parties' && !ctx.partiesOn) return false;
      if (row.id === 'settings') return ctx.settingsOn;
      if (row.right && !ctx.can(row.right)) return false;
      return !row.tab || (ctx.ready(row.tab) && ctx.allowed(row.tab));
    });
  }
  /** The rows of one menu, or null where today's menu stays: in Both, and on the LVLUP side. */
  function menu(where, ctx) {
    if (side !== 'goninja') return null;
    return rows(ctx, { rail: 'r', ipad: 'r', bottom: 'b', more: 'm', find: 'f' }[where]);
  }
  function attrs(row) {
    var act = row.act || 'tab';
    return ' data-act="' + act + '"' + (row.tab ? ' data-tab="' + row.tab + '"' : '') + (act === 'cmd-go' ? ' data-kind="page" data-hash="' + row.hash + '" data-floor="' + (row.floor || '') + '"' : '') +
      (act === 'member-stage' ? ' data-stage="leads"' : '') + (act === 'people-view' ? ' data-view="settings"' : '');
  }
  function badge(ctx, row) { return row.id === 'inbox' ? ctx.badge(ctx.unread) : ''; }

  /** The menu drawn with today's classes, so the iPad rail and the phone bar keep their look. */
  function menuHtml(where, ctx) {
    var list = menu(where, ctx);
    if (!list) return null;
    var page = pageOf(ctx.ui);
    if (where === 'bottom') {
      return list.map(function (row) {
        var on = row.id === page && !ctx.ui.moreOpen;
        return '<button type="button" class="navbtn' + (on ? ' on' : '') + '"' + attrs(row) + (on ? ' aria-current="page"' : '') + '><span class="nav-ico">' + ctx.icon(row.icon) + badge(ctx, row) + '</span><span>' + (row.short || row.title) + '</span></button>';
      }).join('') + '<button type="button" class="navbtn' + (ctx.ui.moreOpen || !list.some(function (row) { return row.id === page; }) ? ' on' : '') + '" data-act="more" aria-expanded="' + !!ctx.ui.moreOpen + '"><span class="nav-ico">' + ctx.icon('grid') + '</span><span>More</span></button>';
    }
    var group = '';
    return list.map(function (row) {
      var head = row.group === group ? '' : '<p class="rail-label">' + (group = row.group) + '</p>';
      if (row.id === 'clock') return head + ctx.clock(where === 'more' ? 'big' : 'railbtn', where === 'ipad' && !ctx.wide).replace(/Clock in or out/, where === 'ipad' && !ctx.wide ? row.short : row.title);
      var on = row.id === page;
      if (where === 'more') return head + '<button type="button" class="big' + (on ? ' primary' : '') + '"' + attrs(row) + (on ? ' aria-current="page"' : '') + '>' + row.title + badge(ctx, row) + '</button>';
      var mark = badge(ctx, row);
      var onIcon = where === 'ipad' && !ctx.wide;
      return head + '<button type="button" class="railbtn' + (on ? ' on' : '') + '"' + attrs(row) + (on ? ' aria-current="page"' : '') + '><span class="nav-ico">' + ctx.icon(row.icon) + (onIcon ? mark : '') + '</span><span>' + (where === 'ipad' && !ctx.wide ? row.short || row.title : row.title) + '</span>' + (onIcon ? '' : mark) + '</button>';
    }).join('');
  }
  /** The More sheet of the Go Ninja side: the switch first, then every page that is not in the bar. */
  function moreHtml(ctx) {
    var body = menuHtml('more', ctx);
    if (body == null) return null;
    return '<div class="sheet more-sheet"><button type="button" class="sheet-back" data-act="more-off" aria-label="Close"></button><div class="panel" role="dialog" aria-label="More"><h2>More</h2>' + switcherHtml(ctx, 'more') + body + (ctx.classic || '') + signOutHtml(ctx) + '</div></div>';
  }
  /** The bar at the top: the logo switch for a phone, and the locations as buttons on the Go Ninja side. */
  function barHtml(html, ctx) {
    var logo = switcherHtml(ctx, 'phone');
    var places = placesHtml(ctx);
    if (!logo && !places) return html;
    html = html.replace('<div class="school-bar">', function (tag) { return tag + logo; });
    if (places) html = html.replace(/<label for="school-scope">[\s\S]*?<\/label>/, function () { return places; }).replace('Find a student or a page', 'Find<span class="sd-long"> a child, a family or a page</span>');
    return html;
  }
  /** The rows Find shows for pages. */
  function findRows(ctx) {
    var list = menu('find', ctx);
    return list && list.map(function (row) {
      return { kind: 'page', menu: row.where !== 'f', tab: row.tab || (row.id === 'parties' ? 'today' : 'people'), title: row.title, hint: row.hint, hash: row.hash, floor: row.floor || '', settings: row.id === 'settings' };
    }).concat([{ kind: 'clock', title: 'Clock in or out', hint: 'Opens the staff time clock' }]);
  }

  /* ---- Find: the children on this side's own lists ---- */
  var find = { q: '', state: '', rows: [], more: false };
  /** Asked once for each word, a moment after the last letter. */
  function findKids(q, ctx, api) {
    q = String(q || '').trim();
    if (q !== find.q) {
      var mine = find = { q: q, state: q.length < 2 ? '' : 'wait', rows: [], more: false };
      if (mine.state) root.setTimeout(function () {
        if (find !== mine) return;
        api('/v1/goninja/find?q=' + encodeURIComponent(q)).then(function (res) {
          if (find !== mine) return;
          mine.state = res && res.ok && res.body && Array.isArray(res.body.found) ? 'ready' : 'bad';
          mine.rows = mine.state === 'ready' ? res.body.found : [];
          mine.more = mine.state === 'ready' && res.body.more === true;
          ctx.render();
        });
      }, 250);
    }
    return find.rows.map(function (one, at) {
      var day = one.on ? new Date(one.on + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '';
      return { kind: 'gnkid', id: String(at), title: [one.first, one.last].filter(Boolean).join(' ') + (one.age != null ? ', ' + one.age : ''), hint: [one.name, day, listOf('goninja').length > 1 ? name(one.locationId) : '', one.parentName ? 'Parent: ' + one.parentName : ''].filter(Boolean).join(' · ') };
    });
  }
  function findNote(ctx) {
    var words = find.state === 'wait' ? 'Looking on the lists.' : find.state === 'bad' ? 'The After School, camp and party lists did not answer. Type again to look once more.' : find.more ? 'There are more. Type more of the name.' : '';
    return words ? '<p class="sd-note" role="status">' + (find.state === 'bad' ? ctx.icon('alert') : '') + '<span>' + words + '</span></p>' : '';
  }
  function foundHit(id) { return find.rows[Number(id)] || null; }

  function signOutHtml(ctx) {
    return '<div class="sd-out"><p>' + (ctx.ui.actorEmail ? 'Signed in as ' + ctx.esc(ctx.ui.actorEmail) : 'Signed in') + '</p><button type="button" class="big" data-act="sign-out">Sign out</button></div>';
  }

  /** What to show instead of the page: the login is not known yet, or one location must be chosen first. */
  function asks(ui) { return side === 'goninja' && scope() === 'all' && !!ONE_PLACE[pageOf(ui)]; }
  function askHtml(ctx) {
    if (waiting() || (!answered && NEW_TABS.indexOf(pageOf(ctx.ui)) >= 0)) {
      return failed ? '<div class="sd-ask" role="alert"><h1>Go Ninja did not load</h1><p>The CRM did not answer. Check the internet, then press Try again.</p><button type="button" class="big primary" data-act="sd-retry">Try again</button></div>'
        : '<p class="quiet" role="status">Loading.</p>';
    }
    if (!asks(ctx.ui)) return '';
    var what = ONE_PLACE[pageOf(ctx.ui)];
    return '<section class="sd-ask"><h1 id="sd-ask-title" tabindex="-1">' + listOf('goninja').map(name).join(' or ') + '?</h1><p>' + what + (/s$/.test(what) ? ' show' : ' shows') + ' one location at a time.' +
      (pageOf(ctx.ui) === 'pos' ? ' The money goes to the bank account of the location you choose.' : '') + '</p><div class="sd-ask-acts">' + listOf('goninja').map(function (id) {
        return '<button type="button" class="big primary" data-act="sd-pick" data-id="' + id + '">' + ctx.esc(name(id)) + '</button>';
      }).join('') + '</div></section>';
  }
  /** Both, Waunakee, Verona in the bar at the top. A picker stays for more than three. */
  function placesHtml(ctx) {
    if (side !== 'goninja' || !known) return '';
    var list = schools([]);
    if (list.length < 2) return '<p class="sd-one">' + ctx.esc(list[0] ? list[0].name : '') + '</p>';
    var at = scope();
    return '<div class="sd-places" role="group" aria-label="Location">' + list.map(function (row) {
      var on = row.id === at;
      return '<button type="button" id="sd-place-' + row.id + '" class="' + (on ? 'on' : '') + '" data-act="sd-pick" data-id="' + row.id + '" aria-pressed="' + on + '"' + (row.id === 'all' ? ' aria-label="Both locations"' : '') + '>' + (row.id === 'all' ? 'Both' : ctx.esc(row.name)) + '</button>';
    }).join('') + '</div>';
  }

  /* ---- a redraw keeps what was typed and where the cursor was ---- */
  function keep() {
    var doc = root.document;
    if (!doc || !doc.querySelectorAll) return null;
    var kept = { boxes: [], at: '' };
    [].forEach.call(doc.querySelectorAll('input[id], textarea[id], select[id]'), function (box) {
      if (!OURS.test(box.id) || box.hasAttribute('data-fresh')) return;
      kept.boxes.push([box.id, box.type === 'checkbox' || box.type === 'radio' ? box.checked : box.value]);
    });
    var active = doc.activeElement;
    if (active && active.id && OURS.test(active.id)) {
      kept.at = active.id;
      try { kept.from = active.selectionStart; kept.to = active.selectionEnd; } catch (err) { /* a number box has no cursor place */ }
    }
    return kept;
  }
  function restore(kept) {
    var doc = root.document;
    showing = null;
    if (!doc || !doc.getElementById) return;
    ((kept && kept.boxes) || []).forEach(function (row) {
      var box = doc.getElementById(row[0]);
      if (!box || box.hasAttribute('data-fresh')) return;
      if (box.type === 'checkbox' || box.type === 'radio') box.checked = row[1];
      else if (box.value !== row[1]) box.value = row[1];
    });
    var want = focusId || (kept && kept.at) || '';
    var node = want ? doc.getElementById(want) : null;
    if (node && node.focus) {
      node.focus(focusId && !focusStill ? undefined : { preventScroll: true });
      if (focusId && focusStill === 'show') showing = node;
      if (focusId && node.select && node.hasAttribute('data-select')) node.select();
      else if (focusId && node.value && node.selectionStart === 0) { try { node.setSelectionRange(node.value.length, node.value.length); } catch (err) { /* no cursor place */ } }
      else if (!focusId && kept && kept.from != null) { try { node.setSelectionRange(kept.from, kept.to); } catch (err) { /* no cursor place */ } }
    }
    // A list that is still loading has not drawn its title yet, so the wish waits a few seconds.
    if (node || !focusId || (kept && kept.from != null) || Date.now() - focusAt > 5000) focusId = '';
  }
  /** The page goes to what was asked for: the list that was opened, or the week somebody came back from.
   *  It runs after the page is back at the height it had. */
  function show() {
    step();
    var node = showing;
    showing = null;
    if (node && node.scrollIntoView) node.scrollIntoView({ block: node.tagName === 'H2' ? 'start' : 'center' });
  }
  /** After the next draw the cursor goes here. `still`: true leaves the page where it is, 'show' brings the page there. */
  function focusOn(id, still) { focusId = id; focusStill = still || false; focusAt = Date.now(); }

  /* ---- the browser's Back on the Go Ninja side ----
   * The pages write their own address over the last one. `step` looks after each draw and each press. A new
   * address gets a step in the browser, so Back goes one page back. Something open on top (a sheet, a child's
   * page, Enroll, Find, one party, one conversation) gets one extra step with the same address, so Back closes
   * it, also on the first page. Something typed asks first. When it was closed on the page, its step stays for
   * the next thing. `host.steps` is false once the CRM does this for every page. */
  var OVER = '.drawer [data-act="close"], .sheet-back, .cmd-back';
  var INSIDE = '.mc-back, .pd-back, [data-act="pd-leave"]'; // one conversation or one party fills the page
  var ASK = 'Close without saving? What you typed will be gone.';
  var last = '';      // the address on the screen
  var n = 0;          // the step the browser is on. A later one has a higher number
  var extra = false;  // this step is the extra one
  var going = false;  // the browser went there itself
  var typed = {};     // boxes somebody typed in: the words that were there before
  var filled = false; // something was typed in Enroll, which draws its boxes again
  function stepping() { return !!(host && host.steps && side === 'goninja' && root.history && root.history.pushState && root.addEventListener); }
  function stamp(how, hash, over) {
    if (how === 'pushState' || !n) n = Math.max(n + 1, Date.now());
    extra = !!over;
    try { root.history[how](over ? { gn: 1, n: n, over: 1 } : { gn: 1, n: n }, '', hash || '#today'); } catch (err) { /* file preview */ }
  }
  function step() {
    if (!stepping()) { last = ''; extra = false; return; }
    var hash = String(root.location.hash || '');
    var at = root.history.state;
    if (!last) { n = (at && at.gn && at.n) || 0; extra = !!(n && at.over); }
    if (last && last !== hash && !going) {
      // The page wrote over the step it was on. The extra one becomes the new page's, and any other one is put back first.
      if (extra) stamp('replaceState', hash);
      else { stamp('replaceState', last); stamp('pushState', hash); }
    } else if (!at || !at.gn || !n) stamp('replaceState', hash, extra);
    last = hash || '#today';
    var open = top();
    if (open && !extra) stamp('pushState', hash, true);
    if (!open || open.name !== 'enroll') filled = false;
    Object.keys(typed).forEach(function (id) { if (!root.document.getElementById(id)) delete typed[id]; });
  }
  function soon() { if (stepping()) root.setTimeout(step, 0); }
  /** What is open on top: how to close it, and whether something typed in it would be lost. A Go Ninja form asks by itself. */
  function top() {
    var doc = root.document;
    var enroll = doc.getElementById('enroll-desk-root');
    if (enroll && enroll.children && enroll.children.length) return { name: 'enroll', lost: function () { return filled && !!enroll.querySelector('[data-enl]'); }, close: function () { doc.dispatchEvent(new root.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } };
    var list = doc.querySelectorAll(OVER);
    if (list.length) {
      var el = list[list.length - 1];
      var box = el.closest ? el.closest('.sheet, .drawer, .cmd-layer') : null;
      return { name: 'over', lost: function () { return changed(function (one) { return !/^(gk|cd|cmd)-/.test(one.id) && (!box || !box.contains || !one.nodeType || box.contains(one)); }); }, close: function () { el.click(); } };
    }
    var back = doc.querySelectorAll(INSIDE)[0];
    if (!back) return null;
    return { name: 'inside', lost: function () {
      var draft = doc.getElementById('staff-draft');
      return (draft && String(draft.value || '').trim() !== '') || changed(function (one) { return /^pd-/.test(one.id); });
    }, close: function () { if (!back.disabled) back.click(); } };
  }
  /** Whether a box that `mine` takes has other words than before somebody typed. */
  function changed(mine) {
    return Object.keys(typed).some(function (id) { var one = root.document.getElementById(id); return !!one && mine(one) && String(one.value || '').trim() !== typed[id].trim(); });
  }
  function onBack(event) {
    var at = event.state;
    if (!stepping() || !last || !at || !at.gn) return; // a pressed link has no mark: it is not Back
    var was = last;
    var had = extra;
    var forward = at.n > n;
    var open = forward ? null : top();
    n = at.n;
    extra = !!at.over;
    if (open) {
      if (!had) stamp('pushState', was); // it had no step of its own, so the page under it was left
      if (!open.lost() || root.confirm(ASK)) { typed = {}; open.close(); }
      step();
      return;
    }
    // The step of something that was closed on the page already. This press goes to the page before.
    if (had && !forward && root.location.hash === was) { root.history.back(); return; }
    going = true;
    root.setTimeout(function () { going = false; }, 1000);
    var list = /^(#(?:camps|nights|academy))\/([\w-]+)$/.exec(was);
    if (list && root.location.hash === list[1]) focusOn('cd-open-' + list[2], 'show');
  }
  /** Back closed something, so the page under it stays: the other parts of the CRM do not hear of it. */
  function onHash(event) {
    if (stepping() && event.newURL && event.newURL !== root.location.href) event.stopImmediatePropagation();
    else if (going) root.setTimeout(function () { going = false; }, 0); // after the page was opened
    else if (stepping()) { // another address was typed, and the browser made its step. A form does not stay over that page
      if (last && last !== root.location.hash) { n = 0; last = root.location.hash; stamp('replaceState', last); }
      var sheet = root.document.querySelector('.sheet-back');
      if (sheet) sheet.click();
    }
  }
  if (root.document && root.document.addEventListener) {
    // Enroll opens and closes without a draw of the page.
    root.document.addEventListener('click', soon);
    root.document.addEventListener('keydown', soon);
    root.document.addEventListener('input', function (event) {
      var box = event.target;
      if (!box || !stepping()) return;
      if (box.getAttribute && box.getAttribute('data-enl')) filled = true;
      else if (box.id && !(box.id in typed) && box.type !== 'checkbox' && box.type !== 'radio') typed[box.id] = String(box.defaultValue || '');
    }, true);
  }

  /* ---- taps and keys ---- */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('sd-') !== 0) return false;
    if (act === 'sd-menu') {
      var where = el.getAttribute('data-where');
      openAt = openAt === where ? '' : where;
      focusOn(openAt ? 'sd-' + where + '-' + side : 'sd-btn-' + where);
      ctx.render();
    } else if (act === 'sd-set') {
      var at = openAt;
      ctx.ui.moreOpen = false;
      focusOn('sd-btn-' + (at || 'phone'));
      set(el.getAttribute('data-side'));
    } else if (act === 'sd-pick') {
      host.pick(el.getAttribute('data-id'));
    } else if (act === 'sd-retry') { failed = false; host.retry(); ctx.render(); }
    return true;
  }
  function close(back) {
    if (!openAt) return false;
    if (back) focusOn('sd-btn-' + openAt);
    openAt = '';
    host.render();
    return true;
  }
  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('keydown', function (event) {
      if (!openAt) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      var list = [].slice.call(root.document.querySelectorAll('.sd-list .sd-choice'));
      var i = list.indexOf(root.document.activeElement);
      if (!list.length) return;
      event.preventDefault();
      list[(i + (event.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].focus();
    }, true);
    root.document.addEventListener('click', function (event) {
      if (openAt && event.target && event.target.closest && !event.target.closest('.sd-switch')) close(false);
    });
  }

  root.CrmSide = {
    use: use, learn: learn, lost: lost, now: now, waiting: waiting, set: set, query: query, schools: schools, scope: scope, place: place, name: name, here: here, pick: pick, to: to, holds: holds,
    sides: function () { return known; }, menu: menu, menuHtml: menuHtml, findRows: findRows, page: pageOf, settle: settle, asks: asks, askHtml: askHtml, placesHtml: placesHtml, switcherHtml: switcherHtml,
    shopHtml: shopHtml, moreHtml: moreHtml, barHtml: barHtml, keep: keep, restore: restore, show: show, findKids: findKids, findNote: findNote, foundHit: foundHit, signOutHtml: signOutHtml, focusOn: focusOn, handle: handle,
  };
})(typeof window !== 'undefined' ? window : globalThis);
