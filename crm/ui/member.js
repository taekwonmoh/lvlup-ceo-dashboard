/* Member and family portal. Sandbox preview. One tap switches the person. */
(function () {
  var rules = window.CrmRules;
  var data = window.CRM_PREVIEW;
  var uiLib = window.CrmUi;
  var esc = uiLib.esc;
  var store = uiLib.load();
  var ui = {
    tab: 'home',
    more: false,
    connect: false,
    toast: null,
    cart: [],
    sizes: {},
    category: 'All',
    fulfill: 'studio_pickup',
    pickupSchool: 'waunakee',
    address: { line1: '100 Sample Lane', city: 'Waunakee', region: 'WI', postal: '53597' },
    partyStep: 1,
    partyHost: '',
    party: { locationId: '', date: '', time: '', packageId: '' },
    day: store.today,
    cardOpen: false,
    draft: '',
    catalog: null,
    focusEvent: '',
    liveNote: 'Live sandbox. Charges are off.',
    signOpen: false,
    billingLive: null,
    cardOnFile: null,
  };
  var NAV = [
    ['home', 'Home', 'home'],
    ['classes', 'Classes', 'calendar'],
    ['events', 'Events', 'spark'],
    ['profile', 'Progress', 'chart'],
    ['more', 'More', 'grid'],
  ];
  // Grouped so "More" reads as two short lists, not a flat dump of eight.
  var MORE_GROUPS = [
    ['My account', [
      ['billing', 'Payments', 'card'],
      ['upgrade', 'Upgrade', 'star'],
      ['documents', 'Documents', 'check'],
      ['family', 'Family profile', 'users'],
    ]],
    ['Train & extras', [
      ['compete', 'Compete', 'star'],
      ['practice', 'Practice', 'play'],
      ['shop', 'Pro Shop', 'bag'],
      ['parties', 'Parties', 'star'],
      ['messages', 'Messages', 'message'],
    ]],
  ];
  var TAB_IDS = {
    home: 1, classes: 1, events: 1, profile: 1, documents: 1,
    shop: 1, practice: 1, billing: 1, upgrade: 1, parties: 1, messages: 1, family: 1, compete: 1,
  };
  var PRIMARY = { home: 1, classes: 1, events: 1, profile: 1 };

  function person() { return uiLib.person(store.personId); }
  function save() { uiLib.save(store); }
  function toast(tone, text) { ui.toast = { tone: tone, text: text }; render(); }
  function names() { return uiLib.names(); }

  function unread() {
    return store.messages.some(function (row) { return row.author === 'studio' && !row.readByFamily; });
  }

  function ordersFor(who) {
    return store.orders.filter(function (order) {
      if (who.role === 'parent') return true;
      return order.personId === who.id;
    });
  }

  function weekClasses() {
    return rules.classesForWeek(rules.mondayOf(ui.day)).concat(store.duplicated || []);
  }

  function nextOpenDay(who) {
    var monday = rules.mondayOf(store.today);
    var rows = rules.classesForWeek(monday).concat(rules.classesForWeek(rules.addDays(monday, 7)));
    var fit = rows.filter(function (cls) { return rules.classFits(who, cls) && cls.date >= store.today; });
    fit.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    return fit[0] ? fit[0].date : store.today;
  }

  function catalog() { return ui.catalog || data.catalog; }

  function beltOf(row) {
    if (!row || row.role === 'parent') return 'belt-parent';
    var name = String(row.belt || '').toLowerCase();
    if (name === 'yellow') return 'belt-yellow';
    if (name === 'white' || name === 'new') return 'belt-white';
    if (name === 'green') return 'belt-green';
    return 'belt-gold';
  }

  function avatar(row) {
    var face = row.avatarUrl
      ? '<img class="face" alt="" src="' + esc(row.avatarUrl) + '">'
      : '<span class="face">' + (row.role === 'parent' ? uiLib.icon('person') : esc(row.first.slice(0, 1))) + '</span>';
    return '<span class="avatar ' + beltOf(row) + '">' + face + '<i class="stripe"></i></span>';
  }

  function art(sku) {
    var common = 'fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"';
    if (sku === 'lvlup-hoodie') return '<svg viewBox="0 0 80 80" ' + common + '><path d="M28 18h24l8 10v34H20V28z"/><path d="M32 18c2 6 14 6 16 0"/><path d="M20 32h10M50 32h10"/></svg>';
    if (sku === 'sparring-kit') return '<svg viewBox="0 0 80 80" ' + common + '><circle cx="40" cy="28" r="10"/><path d="M18 58c4-10 10-14 22-14s18 4 22 14"/><path d="M22 40h10M48 40h10"/></svg>';
    if (sku === 'bo-staff') return '<svg viewBox="0 0 80 80" ' + common + '><path d="M24 62 56 18"/><path d="M50 16h10v8"/><path d="M20 56h8v10"/></svg>';
    if (sku === 'goninja-grip-socks') return '<svg viewBox="0 0 80 80" ' + common + '><path d="M30 16h14v28l12 8v10H26V48z"/><path d="M34 24h6M34 30h6M34 36h6"/></svg>';
    return '<svg viewBox="0 0 80 80" ' + common + '><path d="M26 20h28v40H26z"/><path d="M32 20v-4h16v4"/><path d="M34 36h12"/></svg>';
  }

  function render() {
    if (window.CrmScheduler) window.CrmScheduler.use(window.CrmScheduler.ensureState(store.scheduleState));
    if (window.CrmWaivers) window.CrmWaivers.use(window.CrmWaivers.ensureState(store.waivers));
    var who = person();
    document.getElementById('app').innerHTML =
      uiLib.header('member') +
      '<div class="stage"><div class="device">' +
      '<header class="appbar"><div class="brand-row">' + uiLib.logo('mark') + (who.program === 'Go Ninja' ? uiLib.logo('go') : '') + '</div><div class="appbar-meta">' + (who.program === 'Go Ninja' ? 'Go Ninja' : 'Family') + '</div></header>' +
      '<div class="layout"><nav class="sidebar" aria-label="Sections">' + sideNav() + '</nav><main class="main">' +
      switcher() + uiLib.toast(ui.toast) + body(who) +
      '</main></div>' + bottom() + sheet() +
      '</div></div>';
    if (window.CrmWaivers) window.CrmWaivers.mount(document);
    revealFocus();
  }

  function revealFocus() {
    if (ui.tab !== 'events' || !ui.focusEvent) return;
    var node = document.getElementById('event-' + ui.focusEvent);
    var button = node && node.querySelector ? node.querySelector('[data-act="event-go"], [data-act="event-off"]') : null;
    var target = button || node;
    if (target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
  }

  function sideNav() {
    function btn(item) {
      var dot = item[0] === 'messages' && unread() ? '<i class="dot"></i>' : '';
      return '<button type="button" class="' + (ui.tab === item[0] ? 'on' : '') + '" data-act="tab" data-tab="' + item[0] + '">' + uiLib.icon(item[2]) + esc(item[1]) + dot + '</button>';
    }
    // Same shape as the phone: four primary sections, then the grouped "More".
    var primary = [['home', 'Home', 'home'], ['classes', 'Classes', 'calendar'], ['events', 'Events', 'spark'], ['profile', 'Progress', 'chart']].map(btn).join('');
    var groups = MORE_GROUPS.map(function (group) {
      return '<div class="side-group">' + esc(group[0]) + '</div>' + group[1].map(btn).join('');
    }).join('');
    return primary + groups;
  }

  function switcher() {
    return '<div class="switcher" role="tablist" aria-label="Family members">' + data.family.map(function (row) {
      var on = row.id === store.personId ? ' on' : '';
      var detail = row.role === 'parent' ? 'Parent' : row.belt + ' belt';
      return '<button type="button" class="person' + on + '" data-act="person" data-id="' + esc(row.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
        avatar(row) + '<span><strong>' + esc(row.first) + '</strong><small>' + esc(detail) + '</small></span></button>';
    }).join('') + '</div>';
  }

  function navOn(id) {
    if (id === 'more') return !!ui.more || !PRIMARY[ui.tab];
    if (ui.more) return false;
    return ui.tab === id;
  }

  function bottom() {
    return '<nav class="bottom member-tabs" aria-label="Member">' + NAV.map(function (item) {
      var on = navOn(item[0]);
      var dot = item[0] === 'more' && unread() ? '<i class="dot"></i>' : '';
      return '<button type="button" class="navbtn' + (on ? ' on' : '') + '" data-act="tab" data-tab="' + item[0] + '"' + (on ? ' aria-current="page"' : '') + '>' +
        uiLib.icon(item[2]) + '<span>' + esc(item[1]) + '</span>' + dot + '</button>';
    }).join('') + '</nav>';
  }

  function sheet() {
    if (!ui.more && !ui.connect) return '';
    if (ui.connect) {
      return '<div class="sheet"><div class="panel"><h2>Sandbox connection</h2>' +
        '<p class="lede">Use Demo or Live in the top bar. Live reads the sandbox catalog. Charges stay off.</p>' +
        '<div class="stack"><button type="button" class="big" data-act="connect-off">Use Demo</button>' +
        '<button type="button" class="big" data-act="reset-preview">Reset sample data</button></div></div></div>';
    }
    var groups = MORE_GROUPS.map(function (group) {
      return '<h3 class="more-group">' + esc(group[0]) + '</h3><div class="stack">' + group[1].map(function (item) {
        var dot = item[0] === 'messages' && unread() ? ' <i class="dot"></i>' : '';
        return '<button type="button" class="rowbtn" data-act="tab" data-tab="' + item[0] + '">' + esc(item[1]) + dot + '</button>';
      }).join('') + '</div>';
    }).join('');
    return '<div class="sheet"><div class="panel"><h2>More</h2>' + groups +
      '<div class="stack"><button type="button" class="rowbtn" data-act="connect">Sandbox connection</button>' +
      '<button type="button" class="textbtn" data-act="close-more">Close</button></div></div></div>';
  }

  function body(who) {
    if (ui.tab === 'family' && window.CrmProfile) return window.CrmProfile.parentScreen(who, ui);
    if (ui.tab === 'family') return '<h1>Family profile</h1><p class="lede">Contact info, emergency contacts, and medical notes.</p>';
    if (ui.tab === 'profile') return profile(who);
    if (ui.tab === 'billing') return billing(who);
    if (ui.tab === 'upgrade') return upgrade(who);
    if (ui.tab === 'shop') return shop(who);
    if (ui.tab === 'classes') return classes(who);
    if (ui.tab === 'events') return events(who);
    if (ui.tab === 'parties') return parties(who);
    if (ui.tab === 'documents') return documents(who);
    if (ui.tab === 'practice') return practice(who);
    if (ui.tab === 'messages') return messages();
    if (ui.tab === 'compete' && window.CrmCompete) return window.CrmCompete.screen(competeCtx(who));
    return home(who);
  }

  function upcomingTournaments(who) {
    // From the same list the Events tab shows, so every card deep-links to a
    // real entry there.
    return portalEvents(who).filter(function (ev) {
      return ev.eventType === 'tournament' && ev.date >= store.today;
    }).sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
  }

  function competeCtx(who) {
    return {
      esc: esc,
      who: who,
      tournaments: upcomingTournaments(who),
      prettyDate: rules.prettyDate,
      schoolName: function (id) { return uiLib.school(id).name; },
    };
  }

  function home(who) {
    var mine = ordersFor(who);
    var ready = mine.filter(function (order) { return order.fulfillmentStatus === 'ready_for_pickup'; });
    var next = nextClass(who);
    var readyHtml = ready.map(function (order) {
      return '<button type="button" class="card ready" data-act="tab" data-tab="shop"><strong>' + uiLib.icon('store') + esc(rules.orderStatusLabel(order, names())) + '</strong><span class="meta">' + esc(lineSummary(order)) + ' · Tap to see the order</span></button>';
    }).join('');
    var nextHtml = next
      ? '<button type="button" class="hero" data-act="tab" data-tab="classes" style="width:100%;text-align:left;border:none;font:inherit;cursor:pointer;"><span class="live-pill"><i></i> Next class</span><h3>' + esc(next.title) + '</h3><p>' + esc(rules.prettyDate(next.date) + ' · ' + rules.prettyTime(next.time)) + '</p><div class="where">' + uiLib.icon('pin') + esc(uiLib.school(next.locationId).name) + '</div><span class="meta" style="margin-top:6px;display:block;">Tap to see your week →</span></button>'
      : '<div class="card"><h3>Pick a student</h3><p class="lede">Tap Riley or Avery above. Their next class shows up here.</p></div>';
    var gate = uiLib.dataMode() === 'live'
      ? uiLib.liveNote(ui.liveNote) + (ui.signOpen || uiLib.token() ? uiLib.signCard('member') : '<button type="button" class="big" data-act="sign-open">Sign in to the sandbox</button>')
      : '';
    var card = data.referralCard || { code: '', shareUrl: '', earned: 0, pending: 0, applied: 0, friends: [] };
    var share = '';
    try {
      var ref = new URLSearchParams(location.search).get('ref');
      if (ref) share = '<p class="meta">This visit used referral code ' + esc(ref) + '.</p>';
    } catch (err) { share = ''; }
    var refer = '<article class="card" data-refer-card="true"><h3>Refer a Friend</h3><p>Share your link. When your friend becomes a paying member and the first tuition draft succeeds, you earn a bonus month.</p>' +
      '<p><strong>' + esc(card.code) + '</strong></p><p class="meta">' + esc(card.shareUrl) + '</p>' + share +
      '<p>Bonus months earned: <strong>' + esc(card.earned) + '</strong> · Pending ' + esc(card.pending) + ' · Applied ' + esc(card.applied) + '</p>' +
      (card.friends || []).map(function (row) {
        return '<p class="meta">' + esc(row.name) + ' · ' + esc(row.status) + '</p>';
      }).join('') + '</article>';
    var banners = rules.memberEventBannersHtml(portalEvents(who), store.today, esc, placeLabel);
    // "Needs your attention" — the things a family must do themselves so no front
    // desk has to chase them. Surface expired cards and unsigned waivers up top.
    var waiverHome = '';
    if (window.CrmWaivers && who.role !== 'parent') {
      var homePack = window.CrmWaivers.requiredWaivers(window.CrmWaivers.contextForPerson(who));
      if (homePack.prompt) waiverHome = '<button type="button" class="card attn" data-act="tab" data-tab="documents"><strong>⚠ Waiver to sign</strong><span class="meta">Tap to sign ' + esc(who.first) + '’s waiver.</span></button>';
    }
    var cardDue = (data.family || []).some(function (m) { return m.card === 'expired'; })
      ? '<button type="button" class="card attn" data-act="tab" data-tab="billing"><strong>⚠ Card on file expired</strong><span class="meta">Update it so the next tuition draft goes through.</span></button>'
      : '';
    var attention = cardDue + waiverHome;
    var attnBlock = attention ? '<h2 class="attn-head">Needs your attention</h2>' + attention : '';
    return '<h1>Hi, ' + esc(who.first) + '</h1>' + gate + '<p class="lede">Here is what to do next.</p>' + attnBlock +
      banners + nextHtml + readyHtml + refer +
      '<div class="tiles">' +
      tile('classes', 'Book a Class', 'See this week') +
      tile('practice', 'Practice Videos', rules.cycleTheme(store.today)) +
      tile('shop', 'Pro Shop', 'Pickup or ship') +
      tile('events', 'Events', 'Tests and nights out') +
      '</div>';
  }

  function tile(tab, title, sub) {
    var icons = { classes: 'calendar', practice: 'play', shop: 'bag', events: 'spark' };
    return '<button type="button" class="tile" data-act="tab" data-tab="' + tab + '"><span class="ico-wrap">' + uiLib.icon(icons[tab] || 'spark') + '</span>' + esc(title) + '<span>' + esc(sub) + '</span></button>';
  }

  function nextClass(who) {
    var rows = weekClasses().filter(function (cls) { return rules.classFits(who, cls) && cls.date >= store.today; });
    rows.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    return rows[0] || null;
  }

  function lineSummary(order) {
    return (order.lines || []).map(function (line) { return line.qty + ' ' + line.name; }).join(', ');
  }

  // Belt ladder (ATA Songahm) for the rank-date projection. RANK_CYCLE_MONTHS is
  // an estimate for the testing cadence at steady attendance — tune it (or move it
  // to per-school config) when the real pace is confirmed.
  var BELT_LADDER = [
    { id: 'white', name: 'White' }, { id: 'orange', name: 'Orange' }, { id: 'yellow', name: 'Yellow' },
    { id: 'camo', name: 'Camo' }, { id: 'green', name: 'Green' }, { id: 'purple', name: 'Purple' },
    { id: 'blue', name: 'Blue' }, { id: 'brown', name: 'Brown' }, { id: 'red', name: 'Red' },
    { id: 'redblack', name: 'Red/Black' }, { id: 'black', name: '1st Degree Black' },
  ];
  var RANK_CYCLE_MONTHS = 3;
  function rankIndex(id) { id = String(id || '').toLowerCase(); for (var i = 0; i < BELT_LADDER.length; i++) { if (BELT_LADDER[i].id === id) return i; } return 0; }
  function projMonthYear(iso, addMonths) { var d = new Date(iso + 'T12:00:00'); d.setMonth(d.getMonth() + Math.round(addMonths)); return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); }
  function rankProjection(who) {
    // Taekwondo belt students only — Go Ninja (beltRank 'all') has no belt ladder.
    if (!who || who.role === 'parent' || who.beltRank === 'all') return '';
    var idx = rankIndex(who.rankId);
    var blackIdx = BELT_LADDER.length - 1;
    var today = store.today || '2026-12-01';
    if (idx >= blackIdx) {
      return '<div class="card"><h3>🥋 Rank timeline</h3><p>' + esc(who.first) + ' is a Black Belt — congratulations! 🎉 Degree tests are set by the instructor.</p></div>';
    }
    var sn = Math.max(1, who.stripesNeed || 1);
    var frac = Math.min(1, (who.stripes + (who.classesNeed ? who.classes / who.classesNeed : 0)) / sn);
    var toNext = Math.max(0.5, RANK_CYCLE_MONTHS * (1 - frac));
    var next = BELT_LADDER[idx + 1];
    var toBlack = toNext + RANK_CYCLE_MONTHS * (blackIdx - (idx + 1));
    return '<div class="card"><h3>🥋 Rank timeline</h3>' +
      '<div class="split"><strong>Next rank · ' + esc(next.name) + ' belt</strong><span>' + esc(projMonthYear(today, toNext)) + '</span></div>' +
      '<div class="split"><strong>Black belt test</strong><span>' + esc(projMonthYear(today, toBlack)) + '</span></div>' +
      '<p class="meta">Projected at steady attendance (~2 classes a week). Actual timing depends on attendance and testing readiness — your instructor sets the pace.</p></div>';
  }

  function profile(who) {
    var contacts = store.contacts.filter(function (row) { return row.personId === who.id; });
    var credits = window.CrmScheduler && who.role !== 'parent' ? window.CrmScheduler.progressHtml(who, store.today, esc) : '';
    var compete = who.role !== 'parent' && window.CrmCompete ? window.CrmCompete.entryCard(who, esc) : '';
    var progress = who.role === 'parent' ? '' :
      credits + '<div class="card"><h3>' + esc(who.belt) + ' belt</h3><p>' + esc(who.stripes) + ' of ' + esc(who.stripesNeed) + ' stripes toward the next belt</p><div class="bar"><span style="width:' + Math.round((who.stripes / Math.max(1, who.stripesNeed)) * 100) + '%"></span></div><p>' + esc(who.classes) + ' of ' + esc(who.classesNeed) + ' classes on this stripe</p></div>' + rankProjection(who) + compete;
    var isStudent = who.role !== 'parent';
    var head = isStudent
      ? '<h1>' + esc(who.first) + '’s progress</h1><p class="lede">Belt, class credits, and what’s next. Tap a person up top to switch.</p>'
      : '<h1>My family</h1><p class="lede">Tap a person at the top to switch. This page follows them.</p>';
    return head +
      progress +
      '<div class="card"><h3>Family profile</h3><p>Update contact info, emergency contacts, and medical notes.</p><button type="button" class="big primary" data-act="tab" data-tab="family">Edit family profile</button></div>' +
      '<h2>Emergency and pickup</h2><div class="stack">' +
      (contacts.length ? contacts.map(function (row) {
        return '<div class="card"><strong>' + esc(row.name) + '</strong><div class="meta">' + esc(row.kind) + ' · ' + esc(row.relationship) + '</div></div>';
      }).join('') : '<p class="quiet">No contacts yet.</p>') +
      '<label>Name<input id="contact-name" placeholder="Alex Sample"></label>' +
      '<label>Relationship<input id="contact-rel" placeholder="Aunt"></label>' +
      '<div class="row"><button type="button" class="chip" data-act="contact-kind" data-kind="Emergency">Emergency</button><button type="button" class="chip" data-act="contact-kind" data-kind="Pickup">Pickup</button></div>' +
      '<button type="button" class="big primary" data-act="contact-add">Save contact</button></div>' +
      (window.CrmWaivers ? window.CrmWaivers.profileCard(who) : '<h2>Documents</h2><div class="card"><p>Sample documents stay in this preview.</p></div>');
  }

  // A masked payment method from /v1/me/payment-method, rendered read-only.
  // Never a full number: last4 only, and the dots are decorative.
  function maskedMethodLine(method) {
    var brand = method.brand || (method.type === 'bank' ? 'Bank account' : 'Card');
    var tail = method.last4 ? ' •••• ' + esc(String(method.last4)) : '';
    var exp = '';
    if (method.expMonth && method.expYear) {
      var mm = ('0' + method.expMonth).slice(-2);
      var yy = String(method.expYear).slice(-2);
      exp = ' · exp ' + mm + '/' + yy;
    }
    var flag = method.isDefault ? '<span class="meta"> · Default</span>' : '';
    return '<p>' + esc(brand) + tail + exp + flag + '</p>';
  }

  // The read-only "Card on file" card: live masked methods when the endpoint
  // answered, a graceful empty state when the sandbox is configured but nothing
  // is vaulted, otherwise the local sandbox token preview.
  function cardOnFileCard() {
    var live = ui.cardOnFile;
    var open = '<button type="button" class="big" data-act="card-open">Change credit card</button>';
    if (live && live.methods && live.methods.length) {
      var lines = live.methods.map(maskedMethodLine).join('');
      var note = live.source === 'stored'
        ? '<p class="meta">From your stored profile. Sign-in refreshes it.</p>'
        : '<p class="meta">On file in the Authorize.net sandbox vault. Nothing is charged here.</p>';
      return '<div class="card"><h3>Card on file</h3>' + lines + note + open + '</div>';
    }
    if (live && live.configured) {
      return '<div class="card"><h3>Card on file</h3><p class="quiet">No card on file.</p>' +
        '<p class="meta">Add one below. Nothing is charged here.</p>' + open + '</div>';
    }
    var card = store.card;
    return '<div class="card"><h3>Card on file</h3><p>' + esc(card.brand) + (card.exp ? ' · ' + esc(card.exp) : '') + '</p><p class="meta">Token ' + esc(card.token) + '</p>' + open + '</div>';
  }

  function billing(who) {
    var amount = who.planCents || data.family[0].planCents;
    var form = ui.cardOpen
      ? '<div class="card" data-accept-sandbox="true"><h3>Change card</h3><p>Authorize.net Accept.js sandbox. The number stays in this box until you tap Save, then it is thrown away. We keep a token preview only.</p>' +
        '<div class="stack"><label>Card number<input id="card-pan" inputmode="numeric" autocomplete="off" placeholder="•••• •••• •••• ••••" data-accept="cardNumber"></label>' +
        '<label>Expiration<input id="card-exp" placeholder="MM/YY" autocomplete="off"></label>' +
        '<label>Security code<input id="card-cvv" inputmode="numeric" autocomplete="off" placeholder="•••"></label>' +
        '<button type="button" class="big primary" data-act="card-save">Save sandbox token</button>' +
        '<p class="quiet">You can leave the boxes empty. Nothing is charged.</p></div></div>'
      : '';
    var liveBill = ui.billingLive && ui.billingLive.tiles
      ? '<div class="note">Sandbox billing summary. Collected ' + esc(uiLib.money(ui.billingLive.tiles.collected.cents)) + '. Nothing was charged.</div>'
      : '';
    return '<h1>Payments</h1>' + uiLib.liveNote(ui.liveNote) + liveBill + '<p class="lede">Preview only. Nothing is charged from this screen.</p>' +
      '<div class="card" data-bonus-month="true"><div class="meta">Next draft</div><div class="price">' + esc(uiLib.money(0)) + '</div><div>' + esc(rules.prettyDate(data.nextDraftOn)) + ' · Referral bonus month</div>' +
      '<p class="meta">Sample tuition is waived for this draft. Pro Shop stays full price. Nothing was charged.</p></div>' +
      '<div class="card"><div class="meta">Following draft</div><div class="price">' + esc(uiLib.money(amount)) + '</div><div>' + esc(who.plan) + '</div>' +
      '<p>Tuition credit ready: <strong>' + esc(uiLib.money(data.creditCents)) + '</strong></p></div>' +
      cardOnFileCard() + form +
      '<h2>Receipts</h2>' + data.receipts.map(function (row) {
        return '<div class="card split"><div><strong>' + esc(row.label) + '</strong><div class="meta">' + esc(rules.prettyDate(row.on)) + '</div></div><div>' + esc(uiLib.money(row.cents)) + '</div></div>';
      }).join('');
  }

  function upgrade(who) {
    var current = data.tiers.filter(function (tier) { return tier.id === who.planId; })[0];
    var note = '<div class="note">' + uiLib.icon('star') + ' ' + esc(data.tuitionNote) + '</div>';
    if (!current) {
      return '<h1>Upgrade</h1><p class="lede">' + esc(who.first) + ' is on ' + esc(who.plan) + '.</p>' + note +
        '<button type="button" class="big primary" data-act="upgrade" data-id="extra">Ask about extra days</button>';
    }
    var rest = data.tiers.filter(function (tier) { return tier.cents > current.cents; });
    return '<h1>Upgrade</h1><p class="lede">' + esc(who.first) + ' is on ' + esc(current.name) + ' at ' + esc(uiLib.money(current.cents)) + ' every 4 weeks.</p>' + note +
      rest.map(function (tier, index) {
        var diff = tier.cents - current.cents;
          var perks = {
          tiger: ['Sample price only', 'Not a live Tiger Leaders rate', 'Nothing is charged from this preview'],
          adp: ['Athlete Development classes', 'Standard classes included', 'Belt tests included in 2027'],
          legacy: ['Legacy classes', 'Athlete Development classes included', 'Belt tests included in 2027'],
        }[tier.id] || [tier.blurb];
        var priceLine = tier.sample
          ? '<div class="price">' + esc(uiLib.money(tier.cents)) + '</div><span class="sample-tag">⚠ Sample price</span><div class="meta">Placeholder only. Not a live rate.</div>'
          : '<div class="diff">+' + esc(uiLib.money(diff)) + '</div><div class="meta">more every 4 weeks</div>';
        return '<div class="card tier' + (index === 0 ? ' recommend' : '') + '">' +
          (index === 0 ? '<div class="recommend-flag">' + uiLib.icon('star') + ' Recommended</div>' : '<div class="meta">Also available</div>') +
          '<h3>' + esc(tier.name) + '</h3><p>' + esc(tier.blurb) + '</p><ul class="perks">' +
          perks.map(function (perk) { return '<li>' + uiLib.icon('check') + esc(perk) + '</li>'; }).join('') +
          '</ul>' + priceLine +
          '<button type="button" class="big primary" data-act="upgrade" data-id="' + esc(tier.id) + '">Preview this upgrade</button></div>';
      }).join('') +
      (store.upgrade && store.upgrade.personId === who.id ? '<div class="card ready"><strong>Request saved.</strong><div>Nothing was charged.</div></div>' : '');
  }

  function shop(who) {
    var cats = ['All'].concat(catalog().map(function (item) { return item.category; }).filter(function (cat, i, list) { return list.indexOf(cat) === i; }));
    var items = catalog().filter(function (item) { return ui.category === 'All' || item.category === ui.category; });
    var subtotal = ui.cart.reduce(function (sum, line) {
      var item = findItem(line.sku);
      return sum + (item ? item.priceCents * line.qty : 0);
    }, 0);
    var shipping = ui.fulfill === 'ship_to_home' ? data.shippingCents : 0;
    var liveShop = '';
    if (uiLib.dataMode() === 'live') {
      liveShop = uiLib.liveNote(ui.liveNote || 'Live sandbox catalog. Charges are off.');
      if (!uiLib.token()) {
        liveShop += ui.signOpen ? uiLib.signCard('member') : '<button type="button" class="big" data-act="sign-open">Sign in to the sandbox</button>';
      } else liveShop += uiLib.signCard('member');
    }
    var giftBanner = '<a href="buy-gift.html" target="_blank" rel="noopener" style="display:flex;align-items:center;gap:12px;text-decoration:none;background:linear-gradient(135deg,#10131c,#2c4bff);color:#fff;border-radius:14px;padding:14px 16px;margin:0 0 14px;box-shadow:0 2px 10px rgba(44,75,255,.25);">' +
      '<span style="font-size:26px;line-height:1;">🎁</span>' +
      '<span style="flex:1;min-width:0;"><strong style="display:block;font-size:15px;">Gift cards</strong><span style="font-size:12.5px;opacity:.9;">Any amount — for classes, events, lessons, or the shop. Buy one for a family or friend →</span></span></a>';
    return '<h1>Pro Shop</h1>' + liveShop + giftBanner + '<p class="lede">Pick a size, then choose pickup or shipping.</p>' +
      '<div class="chips">' + cats.map(function (cat) {
        return '<button type="button" class="chip' + (ui.category === cat ? ' on' : '') + '" data-act="shop-cat" data-cat="' + esc(cat) + '">' + esc(cat) + '</button>';
      }).join('') + '</div>' +
      items.map(function (item) {
        var size = ui.sizes[item.sku] || '';
        var mark = item.brand === 'goninja' ? '<div class="brand-row" style="margin-bottom:8px">' + uiLib.logo('go') + '</div>' : '';
        return '<article class="product"><div class="product-art">' + art(item.sku) + '</div><div class="product-body">' + mark + '<h3>' + esc(item.name) + '</h3><p>' + esc(item.description) + '</p><div class="price">' + esc(uiLib.money(item.priceCents)) + '</div>' +
          '<div class="chips">' + (item.variants || []).map(function (variant) {
            return '<button type="button" class="chip' + (size === variant ? ' on' : '') + '" data-act="size" data-sku="' + esc(item.sku) + '" data-size="' + esc(variant) + '">' + esc(variant) + '</button>';
          }).join('') + '</div>' +
          '<button type="button" class="big" data-act="add-item" data-sku="' + esc(item.sku) + '"' + (size ? '' : ' disabled') + '>' + (size ? 'Add to bag' : 'Tap a size') + '</button></div></article>';
      }).join('') + cartBlock(who, subtotal, shipping) + orderList(who);
  }

  function findItem(sku) {
    return catalog().filter(function (item) { return item.sku === sku; })[0];
  }

  function cartBlock(who, subtotal, shipping) {
    if (!ui.cart.length) return '<h2>Bag</h2><p class="quiet">Your bag is empty.</p>';
    var lines = ui.cart.map(function (line) {
      var item = findItem(line.sku);
      return '<div class="split"><span>' + esc(line.qty + ' ' + (item ? item.name : line.sku) + ' · ' + line.variant) + '</span><span>' + esc(uiLib.money(item ? item.priceCents * line.qty : 0)) + '</span></div>';
    }).join('');
    var schools = data.schools.map(function (row) {
      return '<button type="button" class="chip' + (ui.pickupSchool === row.id ? ' on' : '') + '" data-act="cart-school" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('');
    var ship = ui.fulfill === 'ship_to_home'
      ? '<div class="stack"><label>Street<input id="ship-line" value="' + esc(ui.address.line1) + '"></label><label>City<input id="ship-city" value="' + esc(ui.address.city) + '"></label><div class="row"><label>State<input id="ship-region" value="' + esc(ui.address.region) + '"></label><label>ZIP<input id="ship-postal" value="' + esc(ui.address.postal) + '"></label></div><p class="meta">Sample home for this preview. Edit it if you want.</p></div>'
      : '<div class="chips">' + schools + '</div><p class="meta">' + esc(uiLib.school(ui.pickupSchool).city) + '</p>';
    return '<h2>Bag</h2><div class="card">' + lines +
      '<button type="button" class="choice' + (ui.fulfill === 'studio_pickup' ? ' on' : '') + '" data-act="cart-method" data-method="studio_pickup">' + uiLib.icon('store') + '<span class="grow"><strong>Pick up at my studio (Free)</strong><small>Ready at the front desk</small></span></button>' +
      '<button type="button" class="choice' + (ui.fulfill === 'ship_to_home' ? ' on' : '') + '" data-act="cart-method" data-method="ship_to_home">' + uiLib.icon('truck') + '<span class="grow"><strong>Ship to my home (' + esc(uiLib.money(data.shippingCents)) + ')</strong><small>Sandbox preview shipping</small></span></button>' +
      ship +
      '<div class="split"><span>Total</span><strong>' + esc(uiLib.money(subtotal + shipping)) + '</strong></div>' +
      '<button type="button" class="big primary" data-act="place-order">Place sandbox preview order</button></div>';
  }

  function orderList(who) {
    var rows = ordersFor(who);
    if (!rows.length) return '';
    return '<h2>Your orders</h2>' + rows.map(function (order) {
      return '<div class="card"><strong>' + esc(rules.orderStatusLabel(order, names())) + '</strong><div class="meta">' + esc(lineSummary(order)) + '</div>' + stepper(order) + '</div>';
    }).join('');
  }

  function stepper(order) {
    var flow = order.fulfillmentMethod === 'studio_pickup'
      ? [['ordered', 'Ordered'], ['ready_for_pickup', 'Ready'], ['picked_up', 'Picked up']]
      : [['ordered', 'Ordered'], ['packed', 'Packed'], ['shipped', 'Shipped'], ['delivered', 'Delivered']];
    var at = flow.findIndex(function (step) { return step[0] === order.fulfillmentStatus; });
    return '<ol class="stepper">' + flow.map(function (step, index) {
      var cls = index < at ? 'done' : index === at ? 'on' : '';
      return '<li class="' + cls + '"><span>' + esc(step[1]) + '</span></li>';
    }).join('') + '</ol>';
  }

  function classes(who) {
    if (who.role === 'parent') {
      return '<h1>Classes</h1><p class="lede">Tap a student at the top. Classes match their program.</p>';
    }
    var monday = rules.mondayOf(ui.day);
    var days = [0, 1, 2, 3, 4, 5].map(function (offset) { return rules.addDays(monday, offset); });
    var rows = weekClasses().filter(function (cls) { return rules.classFits(who, cls) && cls.date === ui.day; });
    return '<h1>Classes</h1><p class="lede">' + esc(who.first) + ' · ' + esc(who.program) + ' · ' + esc(who.belt) + ' belt. Only classes this membership can book.</p>' +
      '<div class="chips">' + days.map(function (iso) {
        return '<button type="button" class="chip' + (ui.day === iso ? ' on' : '') + '" data-act="day" data-date="' + iso + '">' + esc(rules.prettyDate(iso)) + '</button>';
      }).join('') + '</div>' +
      (rows.length ? rows.map(classCard).join('') : '<div class="card"><p>Nothing for this day. Try another day.</p></div>');
  }

  function bookingFor(classId) {
    return store.bookings.filter(function (row) {
      return row.classId === classId && row.personId === store.personId && row.status !== 'cancelled';
    })[0];
  }

  function classOffer(cls, waitlist) {
    if (!window.CrmScheduler) return { ok: true, code: 'ok', message: '', limit: null, priceCents: 0 };
    return window.CrmScheduler.evaluateBooking({
      person: person(),
      session: cls,
      bookings: store.bookings,
      sessions: weekClasses(),
      now: store.today + 'T12:00:00',
      waitlist: waitlist === true,
    });
  }

  function classCard(cls) {
    var mine = bookingFor(cls.id);
    var left = rules.seatsLeft(cls, store.bookings);
    var where = uiLib.school(cls.locationId).name;
    var offer = classOffer(cls, false);
    var limit = offer.limit && offer.limit.max ? '<div class="meta">' + offer.limit.used + ' of ' + offer.limit.max + ' this ' + offer.limit.period + '</div>' : '';
    var credit = window.CrmScheduler ? '<div class="meta">' + esc(window.CrmScheduler.creditLabel(cls.creditWeight)) + '</div>' : '';
    var blocked = !mine && offer && !offer.ok && offer.code !== 'full';
    var state = mine
      ? '<div class="note">' + (mine.status === 'waitlist' ? 'You are on the waitlist.' : mine.status === 'late_cancel' ? 'Late cancel. This still counts on the plan.' : 'You are booked.') + '</div><button type="button" class="big" data-act="cancel-book" data-id="' + esc(cls.id) + '">Cancel</button>'
      : blocked
        ? '<div class="note">' + esc(offer.message) + '</div>'
        : (left > 0
          ? '<button type="button" class="big primary" data-act="book" data-id="' + esc(cls.id) + '">Book</button>'
          : '<button type="button" class="big" data-act="wait" data-id="' + esc(cls.id) + '">Join Waitlist</button>');
    return '<div class="card"><h3>' + esc(cls.title) + '</h3><div>' + esc(rules.prettyTime(cls.time)) + ' · ' + esc(where) + '</div><div class="meta">' + (left > 0 ? left + ' spots left' : 'Full') + '</div>' + credit + limit + state + '</div>';
  }

  function placeLabel(id) {
    var place = uiLib.school(id);
    var name = place.name || id;
    if (place.brand && name.indexOf(place.brand) !== 0) return place.brand + ' ' + name;
    return name;
  }

  function portalEvents(who) {
    var school = uiLib.school(who.school);
    var brand = school.brand === 'Go Ninja' ? 'goninja' : 'lvlup';
    return rules.memberPortalEvents(store.today, brand, store.extraEvents || []);
  }

  function eventWhen(event) {
    return rules.prettyDate(event.date) + (event.endDate && event.endDate !== event.date ? ' – ' + rules.prettyDate(event.endDate) : '') + ' · ' + rules.prettyTime(event.time);
  }

  function eventSignup(who, event) {
    var on = store.eventSignups.some(function (row) { return row.eventId === event.id && row.personId === store.personId; });
    var prompt = eventWaiverPrompt(who, event);
    if (on) {
      return prompt + '<div class="note">' + esc(who.first) + ' is signed up.</div><button type="button" class="big" data-act="event-off" data-id="' + esc(event.id) + '">Remove</button>';
    }
    return prompt + '<button type="button" class="big primary" data-act="event-go" data-id="' + esc(event.id) + '">Register</button>';
  }

  function eventWaiverPrompt(who, event) {
    if (!window.CrmWaivers || !who || who.role === 'parent') return '';
    var pack = window.CrmWaivers.requiredWaivers({
      kind: 'event',
      eventType: event.eventType || event.type,
      locationId: event.locationId,
      brand: event.brand,
      subjectKind: 'event',
      subjectId: event.id,
      participant: { id: who.id, name: who.first + ' ' + who.last, age: who.age },
    });
    if (!pack.prompt) return '';
    var extra = ' data-kind="event" data-type="' + esc(event.eventType || event.type) + '" data-school="' + esc(event.locationId) + '" data-brand="' + esc(event.brand || '') + '" data-subject="' + esc(event.id) + '" data-person="' + esc(who.id) + '" data-code="event_tournament"';
    return window.CrmWaivers.promptHtml(pack, extra);
  }

  function events(who) {
    var school = uiLib.school(who.school);
    var brand = school.brand === 'Go Ninja' ? 'goninja' : 'lvlup';
    var lede = brand === 'lvlup'
      ? 'Summer Camps and Parents\' Night Out at Go Ninja Waunakee and Go Ninja Verona are listed here too.'
      : 'One tap signs up ' + who.first + '.';
    var rows = portalEvents(who);
    if (ui.focusEvent) {
      rows = rows.slice().sort(function (a, b) {
        if (a.id === ui.focusEvent) return -1;
        if (b.id === ui.focusEvent) return 1;
        return 0;
      });
    }
    return '<h1>Events</h1><p class="lede">' + esc(lede) + '</p>' +
      rows.map(function (event) {
        return event.id === ui.focusEvent ? eventDetail(who, event) : eventSummary(who, event);
      }).join('');
  }

  function eventSummary(who, event) {
    var place = uiLib.school(event.locationId);
    return '<div class="card"><span class="badge">' + esc(event.type) + '</span><h3>' + esc(event.title) + '</h3><div>' + esc(eventWhen(event)) + '</div><div class="meta">' + esc(place.name) + (place.city ? ' · ' + place.city : '') + '</div><p>' + esc(event.blurb || '') + '</p>' +
      eventSignup(who, event) + '</div>';
  }

  function eventDetail(who, event) {
    var place = uiLib.school(event.locationId);
    return '<article class="card event-detail" id="event-' + esc(event.id) + '">' +
      rules.eventBannerMedia(event, esc, placeLabel) +
      '<div class="event-detail-body"><span class="badge">' + esc(event.type) + '</span><h2>' + esc(event.title) + '</h2><div>' + esc(eventWhen(event)) + '</div><div class="meta">' + esc(placeLabel(event.locationId)) + (place.city ? ' · ' + place.city : '') + '</div><p>' + esc(event.blurb || '') + '</p>' +
      '<p class="share-link">' + esc(event.publicUrl || '').replace(/-/g, '-<wbr>') + '</p>' +
      '<button type="button" class="big" data-act="event-share" data-url="' + esc(event.publicUrl || '') + '">Share</button>' +
      eventSignup(who, event) + '</div></article>';
  }

  function parties(who) {
    if (ui.partyHost && window.CrmParties) return hostPanel();
    var step = ui.partyStep;
    var bars = '<div class="steps">' + [1, 2, 3].map(function (n) { return '<i class="' + (n <= step ? 'on' : '') + '"></i>'; }).join('') + '</div>';
    if (step === 1) {
      return '<h1>Birthday party</h1><p class="lede">Step 1 of 3 · Pick a school</p>' + bars +
        '<div class="stack">' + data.schools.map(function (row) {
          return '<button type="button" class="choice" data-act="party-school" data-id="' + esc(row.id) + '"><strong>' + esc(row.name) + '</strong><span class="meta">' + esc(row.city) + '</span></button>';
        }).join('') + '</div>' + familyParties(who);
    }
    if (step === 2) {
      var school = uiLib.school(ui.party.locationId);
      var packs = data.packages.filter(function (row) { return row.brand === school.partyBrand; });
      var dates = rules.partyDates(store.today);
      return '<h1>Date and package</h1><p class="lede">Step 2 of 3 · ' + esc(school.name) + '</p>' + bars +
        '<h2>Date</h2><div class="chips">' + dates.map(function (iso) {
          return '<button type="button" class="chip' + (ui.party.date === iso ? ' on' : '') + '" data-act="party-date" data-date="' + iso + '">' + esc(rules.prettyDate(iso)) + '</button>';
        }).join('') + '</div><h2>Time</h2><div class="stack">' + data.partyTimes.map(function (time) {
          var taken = !rules.claimPartySlot(store.parties, { locationId: ui.party.locationId, date: ui.party.date, time: time.id }).ok;
          var label = taken ? time.label + ' · Taken' : time.label;
          return '<button type="button" class="choice' + (ui.party.time === time.id ? ' on' : '') + '" data-act="party-time" data-time="' + esc(time.id) + '"' + (taken || !ui.party.date ? ' disabled' : '') + '>' + esc(label) + '</button>';
        }).join('') + '</div><h2>Package</h2><div class="stack">' + packs.map(function (pack) {
          return '<button type="button" class="choice' + (ui.party.packageId === pack.id ? ' on' : '') + '" data-act="party-pack" data-id="' + esc(pack.id) + '"><strong>' + esc(pack.name) + '</strong><span class="meta">' + esc(uiLib.money(pack.cents) + ' · ' + pack.detail) + '</span></button>';
        }).join('') + '</div>' +
        '<button type="button" class="big primary" data-act="party-next"' + (ui.party.date && ui.party.time && ui.party.packageId ? '' : ' disabled') + '>Continue</button>' +
        '<button type="button" class="textbtn" data-act="party-back">Back</button>';
    }
    var school = uiLib.school(ui.party.locationId);
    var pack = data.packages.filter(function (row) { return row.id === ui.party.packageId; })[0];
    var time = data.partyTimes.filter(function (row) { return row.id === ui.party.time; })[0];
    return '<h1>Confirm</h1><p class="lede">Step 3 of 3 · Check this, then tap Book party.</p>' + bars +
      '<div class="card"><h3>' + esc(pack ? pack.name : 'Package') + '</h3><p>' + esc(school.name) + (school.city ? ' · ' + school.city : '') + '</p><p>' + esc(rules.prettyDate(ui.party.date) + ' · ' + (time ? time.label : '')) + '</p><div class="price">' + esc(pack ? uiLib.money(pack.cents) : '') + '</div><p class="meta">Preview only. The room is held in this sample so two families cannot take the same time.</p></div>' +
      partyWaiverPrompt(who, school) +
      '<button type="button" class="big primary" data-act="party-confirm">Book party</button>' +
      '<button type="button" class="textbtn" data-act="party-back">Back</button>' +
      familyParties(who) +
      partyList();
  }

function hostPanel() {
    var lib = window.CrmParties;
    var row = lib.findSlug(ui.partyHost) || lib.findToken(ui.partyHost);
    var qr = '';
    try {
      if (row && window.CrmQr) qr = window.CrmQr.svgUrl(row.publicUrl, row.childFirst + ' ' + row.childLast);
    } catch (err) { qr = ''; }
    return '<button type="button" class="textbtn" data-act="party-host-back">Back</button>' + lib.hostHtml(row, { qr: qr });
  }

  function familyParties(who) {
    var lib = window.CrmParties;
    if (!lib) return '';
    var rows = lib.partiesForMember(who.id);
    if (!rows.length) return '';
    return '<h2>Your RSVP list</h2>' + rows.map(function (row) {
      var view = lib.hostView(row);
      var tally = view ? view.totals.rsvped + ' RSVP\'d · ' + view.totals.capacity + ' spots' : 'Host link expired';
      return '<button type="button" class="card party-card" data-act="party-host" data-id="' + esc(row.slug) + '"><strong>' + esc(row.childFirst + ' ' + row.childLast) + '</strong><span class="meta">' + esc(tally) + '</span></button>';
    }).join('');
  }

  function partyWaiverPrompt(who, school) {
    if (!window.CrmWaivers) return '';
    var student = who.role === 'parent' ? data.family.filter(function (row) { return row.role !== 'parent'; })[0] : who;
    if (!student) return '';
    var subject = 'party-' + ui.party.locationId + '-' + ui.party.date;
    var host = window.CrmWaivers.requiredWaivers({
      kind: 'party',
      partyRole: 'host',
      locationId: ui.party.locationId,
      brand: school.partyBrand,
      subjectKind: 'party',
      subjectId: subject,
      participant: { id: student.id, name: student.first + ' ' + student.last, age: student.age },
    });
    var extra = ' data-kind="party" data-role="host" data-school="' + esc(ui.party.locationId) + '" data-brand="' + esc(school.partyBrand || '') + '" data-subject="' + esc(subject) + '" data-person="' + esc(student.id) + '" data-code="' + (school.partyBrand === 'goninja' ? 'goninja_membership' : 'lvlup_membership') + '"';
    return window.CrmWaivers.promptHtml(host, extra) + '<p class="quiet">Guests sign the party guest waiver on the RSVP page.</p>';
  }

  function documents(who) {
    var lib = window.CrmWaivers;
    if (!lib) return '<h1>Documents</h1><p class="quiet">Waiver library did not load.</p>';
    lib.use(lib.ensureState(store.waivers));
    if (ui.waiverScreen === 'record') {
      var sig = (lib._state.signatures || []).filter(function (row) { return row.id === ui.waiverRecord; })[0];
      return lib.recordHtml(sig);
    }
    if (ui.waiverScreen === 'sign') return lib.signingHtml(memberSignPlan());
    return lib.documentsHtml(who, data.family, lib._state);
  }

  function memberSignPlan() {
    var lib = window.CrmWaivers;
    var who = person();
    var focus = data.family.filter(function (row) { return row.id === ui.waiverPerson; })[0] || who;
    return lib.signPlan(focus, data.family, ui.waiverFocus, {
      household: !ui.waiverContext,
      focusId: focus.id,
      method: ui.waiverMethod || 'drawn',
      context: ui.waiverContext || null,
      draft: ui.waiverDraft || null,
    });
  }

  function waiverCtx() {
    return {
      mode: 'member',
      store: store,
      ui: ui,
      save: save,
      render: render,
      toast: toast,
      person: person,
      signPlan: memberSignPlan,
    };
  }

  function partyList() {
    var mine = store.parties.filter(function (row) { return row.personId === store.personId; });
    if (!mine.length) return '';
    return '<h2>Booked</h2>' + mine.map(function (row) {
      var link = row.slug ? '<button type="button" class="big" data-act="party-host" data-id="' + esc(row.slug) + '">Open the RSVP list</button>' : '';
      return '<div class="card ready"><strong>' + esc(uiLib.school(row.locationId).name) + '</strong><div>' + esc(rules.prettyDate(row.date) + ' · ' + row.time) + '</div>' + link + '</div>';
    }).join('');
  }

  function practice(who) {
    var theme = rules.cycleTheme(store.today);
    var videos = rules.videosFor(who, theme);
    if (!videos.length) return '<h1>Practice at home</h1><p class="lede">Tap a student. Videos follow their belt and this cycle.</p>';
    return '<h1>Practice at home</h1><p class="lede">' + esc(who.belt) + ' belt · ' + esc(theme) + ' cycle</p>' +
      videos.map(function (video) {
        var key = who.id + '|' + store.today + '|' + video.id;
        var done = !!store.practiced[key];
        return '<div class="card"><span class="theme-badge">' + uiLib.icon('spark') + esc(theme) + '</span><h3>' + esc(video.title) + '</h3><div class="meta">' + esc(video.meta) + '</div>' +
          '<div class="cinema"><iframe class="video" src="' + esc(rules.vimeoUrl) + '" title="' + esc(video.title) + '" allow="fullscreen" allowfullscreen></iframe><div class="playcap">' + uiLib.icon('play') + ' Play</div></div>' +
          '<button type="button" class="big' + (done ? ' ok' : '') + '" data-act="practiced" data-id="' + esc(video.id) + '">' + (done ? 'Practiced today' : 'Mark practiced today') + '</button></div>';
      }).join('');
  }

  function messages() {
    var changed = false;
    store.messages.forEach(function (row) {
      if (row.author === 'studio' && !row.readByFamily) { row.readByFamily = true; changed = true; }
    });
    if (changed) save();
    return '<h1>Messages</h1><p class="lede">Studio chat for this sample family. Delivery outside the preview is off.</p>' +
      store.messages.map(function (row) {
        var who = row.author === 'studio' ? 'Studio' : 'You';
        var read = row.author === 'family' ? (row.readByStaff ? 'Read by the studio' : 'Sent') : 'Read';
        return '<div class="card"><strong>' + esc(who) + '</strong><p>' + esc(row.body) + '</p><div class="meta">' + esc(read) + '</div></div>';
      }).join('') +
      '<label>Reply<textarea id="msg-draft">' + esc(ui.draft) + '</textarea></label>' +
      '<div class="chips">' + data.templates.map(function (row) {
        return '<button type="button" class="chip" data-act="template" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
      }).join('') + '</div>' +
      '<button type="button" class="big primary" data-act="send-message">Send</button>';
  }

  function readAddress() {
    var line = document.getElementById('ship-line');
    if (!line) return ui.address;
    ui.address = {
      line1: line.value.trim(),
      city: (document.getElementById('ship-city') || {}).value.trim(),
      region: (document.getElementById('ship-region') || {}).value.trim().toUpperCase(),
      postal: (document.getElementById('ship-postal') || {}).value.trim(),
    };
    return ui.address;
  }

  function onClick(event) {
    var el = event.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    var who = person();
    if (act === 'toast-off') { ui.toast = null; render(); return; }
    if (window.CrmWaivers && window.CrmWaivers.handle(act, el, waiverCtx())) return;
    if (uiLib.handleAuthAct(act, function (tone, text) {
      if (tone === 'ok' && (act === 'auth-code' || act === 'auth-token' || act === 'sign-out')) pullLive();
      toast(tone, text);
    })) return;
    if (act === 'data-mode') {
      uiLib.setDataMode(el.getAttribute('data-mode'));
      if (uiLib.dataMode() !== 'live') ui.catalog = null;
      ui.signOpen = false;
      pullLive();
      render();
      return;
    }
    if (act === 'sign-open') { ui.signOpen = true; render(); return; }
    if (window.CrmProfile && window.CrmProfile.handle(act, el, { toast: toast, render: render, today: store.today, mode: 'parent', ui: ui, memberId: who.id })) return;
    if (act === 'close-more') { ui.more = false; render(); return; }
    if (act === 'connect') { ui.more = false; ui.connect = true; render(); return; }
    if (act === 'connect-off') { uiLib.setDataMode('demo'); ui.catalog = null; ui.connect = false; toast('ok', 'Back on Demo. The sample studio stays on this device.'); return; }
    if (act === 'reset-preview') { store = uiLib.reset(); if (window.CrmProfile) window.CrmProfile.reset(); ui.connect = false; ui.cart = []; ui.catalog = null; toast('ok', 'Sample data is fresh.'); return; }
    if (act === 'person') {
      store.personId = el.getAttribute('data-id');
      ui.pickupSchool = person().school || 'waunakee';
      save();
      ui.toast = null;
      render();
      return;
    }
    if (act === 'tab') {
      ui.focusEvent = '';
      goTab(el.getAttribute('data-tab'));
      return;
    }
    if (act === 'events-all') { ui.focusEvent = ''; goTab('events'); return; }
    if (act === 'event-open') {
      ui.focusEvent = el.getAttribute('data-id') || '';
      goTab('events');
      return;
    }
    if (act === 'shop-cat') { ui.category = el.getAttribute('data-cat'); render(); return; }
    if (act === 'size') { ui.sizes[el.getAttribute('data-sku')] = el.getAttribute('data-size'); render(); return; }
    if (act === 'add-item') {
      var sku = el.getAttribute('data-sku');
      var variant = ui.sizes[sku];
      if (!variant) return;
      var existing = ui.cart.filter(function (line) { return line.sku === sku && line.variant === variant; })[0];
      if (existing) existing.qty += 1;
      else ui.cart.push({ sku: sku, variant: variant, qty: 1 });
      toast('ok', 'Added to your bag.');
      return;
    }
    if (act === 'cart-method') {
      if (ui.fulfill === 'ship_to_home') readAddress();
      ui.fulfill = el.getAttribute('data-method');
      render();
      return;
    }
    if (act === 'cart-school') { ui.pickupSchool = el.getAttribute('data-id'); render(); return; }
    if (act === 'place-order') { placeOrder(who); return; }
    if (act === 'day') { ui.day = el.getAttribute('data-date'); render(); return; }
    if (act === 'book' || act === 'wait') {
      var classId = el.getAttribute('data-id');
      var chosen = weekClasses().filter(function (cls) { return cls.id === classId; })[0];
      if (chosen && window.CrmScheduler) {
        var offer = classOffer(chosen, act === 'wait');
        if (!offer.ok) { toast('bad', offer.message); return; }
      }
      var status = act === 'wait' ? 'waitlist' : 'booked';
      store.bookings = store.bookings.filter(function (row) { return !(row.classId === classId && row.personId === who.id); });
      store.bookings.push({ classId: classId, personId: who.id, status: status });
      save();
      if (uiLib.dataMode() === 'live' && uiLib.token() && status === 'booked') {
        uiLib.api('/v1/sessions/' + encodeURIComponent(classId) + '/bookings', {
          method: 'POST',
          body: { memberId: who.id },
        }).then(function (res) {
          if (res.offline) toast('bad', 'Saved on this device. The sandbox API is offline.');
          else if (!res.ok) toast('ok', 'Saved on this device. The sandbox did not take this class. Nothing was charged.');
          else toast('ok', 'Booked on the sandbox. Nothing was charged.');
        });
        return;
      }
      toast('ok', status === 'waitlist' ? who.first + ' is on the waitlist.' : 'Booked. ' + who.first + ' is in.');
      return;
    }
    if (act === 'cancel-book') {
      var id = el.getAttribute('data-id');
      var dropping = weekClasses().filter(function (cls) { return cls.id === id; })[0];
      var late = false;
      if (dropping && window.CrmScheduler) {
        var timing = window.CrmScheduler.cancelTiming({
          now: store.today + 'T12:00:00',
          sessionDate: dropping.date,
          startLocal: dropping.time,
          cutoffMin: dropping.cancelCutoffMin,
        });
        late = timing.timing === 'late';
      }
      store.bookings.forEach(function (row) {
        if (row.classId === id && row.personId === who.id) row.status = late ? 'late_cancel' : 'cancelled';
      });
      save();
      toast('ok', late ? 'Late cancel. It still counts on this plan.' : 'Canceled.');
      return;
    }
    if (act === 'event-share') {
      var shareUrl = el.getAttribute('data-url') || '';
      var shared = function () { toast('ok', 'Link copied.'); };
      if (navigator.share) {
        navigator.share({ title: 'Event', url: shareUrl }).then(shared, function () {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(shareUrl).then(shared, shared);
          else shared();
        });
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(shareUrl).then(shared, shared);
      else shared();
      return;
    }
    if (act === 'event-go' || act === 'event-off') {
      var eventId = el.getAttribute('data-id');
      store.eventSignups = store.eventSignups.filter(function (row) { return !(row.eventId === eventId && row.personId === who.id); });
      if (act === 'event-go') store.eventSignups.push({ eventId: eventId, personId: who.id });
      save();
      toast('ok', act === 'event-go' ? who.first + ' is signed up.' : 'Signup removed.');
      return;
    }
    if (act === 'party-school') {
      ui.party = { locationId: el.getAttribute('data-id'), date: rules.partyDates(store.today)[0], time: '', packageId: '' };
      ui.partyStep = 2;
      render();
      return;
    }
    if (act === 'party-date') { ui.party.date = el.getAttribute('data-date'); ui.party.time = ''; render(); return; }
    if (act === 'party-time') { ui.party.time = el.getAttribute('data-time'); render(); return; }
    if (act === 'party-pack') { ui.party.packageId = el.getAttribute('data-id'); render(); return; }
    if (act === 'party-back') { ui.partyStep = Math.max(1, ui.partyStep - 1); render(); return; }
    if (act === 'party-next') { ui.partyStep = 3; render(); return; }
    if (act === 'party-confirm') { confirmParty(who); return; }
    if (act === 'party-host') { ui.partyHost = el.getAttribute('data-id') || ''; ui.tab = 'parties'; render(); return; }
    if (act === 'party-host-back') { ui.partyHost = ''; render(); return; }
    if (act === 'party-copy') {
      var copiedText = el.getAttribute('data-url') || '';
      var copyTarget = el.getAttribute('data-target');
      if (copyTarget) {
        var copyNode = document.getElementById(copyTarget);
        copiedText = copyNode ? copyNode.value : copiedText;
      }
      var copied = function () { toast('ok', 'Copied.'); };
      if (navigator.clipboard && navigator.clipboard.writeText && copiedText) navigator.clipboard.writeText(copiedText).then(copied, copied);
      else copied();
      return;
    }
    if (act === 'practiced') {
      var key = who.id + '|' + store.today + '|' + el.getAttribute('data-id');
      store.practiced[key] = !store.practiced[key];
      save();
      toast('ok', store.practiced[key] ? 'Marked practiced today.' : 'Cleared.');
      return;
    }
    if (act === 'template') {
      var template = data.templates.filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      ui.draft = template ? template.body : ui.draft;
      render();
      return;
    }
    if (act === 'send-message') {
      var box = document.getElementById('msg-draft');
      var text = (box ? box.value : ui.draft).trim();
      if (!text) { toast('bad', 'Write a message first.'); return; }
      store.messages.push({ id: 'm' + Date.now(), author: 'family', body: text, readByFamily: true, readByStaff: false });
      ui.draft = '';
      save();
      toast('ok', 'Sent in this preview. The studio can see it on the staff desk.');
      return;
    }
    if (act === 'upgrade') {
      store.upgrade = { personId: who.id, tierId: el.getAttribute('data-id') };
      save();
      toast('ok', 'Upgrade preview saved. Nothing was charged.');
      return;
    }
    if (act === 'card-open') { ui.cardOpen = true; render(); return; }
    if (act === 'card-save') { saveCard(); return; }
    if (act === 'contact-kind') { ui.contactKind = el.getAttribute('data-kind'); return; }
    if (act === 'contact-add') { addContact(who); return; }
  }

  function addContact(who) {
    var name = (document.getElementById('contact-name').value || '').trim();
    var rel = (document.getElementById('contact-rel').value || '').trim();
    if (!name || !rel) { toast('bad', 'Add a name and how they know the family.'); return; }
    store.contacts.push({ id: 'c' + Date.now(), personId: who.id, kind: ui.contactKind || 'Emergency', name: name, relationship: rel });
    save();
    toast('ok', 'Contact saved in this preview.');
  }

  // Load the Authorize.net SANDBOX Accept.js and resolve window.Accept.
  function loadAcceptJs() {
    return new Promise(function (resolve, reject) {
      if (window.Accept && typeof window.Accept.dispatchData === 'function') { resolve(window.Accept); return; }
      var existing = document.getElementById('accept-js-sandbox');
      if (existing) {
        existing.addEventListener('load', function () { resolve(window.Accept); });
        existing.addEventListener('error', function () { reject(new Error('Accept.js did not load')); });
        if (window.Accept) resolve(window.Accept);
        return;
      }
      var s = document.createElement('script');
      s.id = 'accept-js-sandbox';
      s.src = 'https://jstest.authorize.net/v1/Accept.js';
      s.charset = 'utf-8';
      s.onload = function () { resolve(window.Accept); };
      s.onerror = function () { reject(new Error('Accept.js did not load')); };
      document.head.appendChild(s);
    });
  }

  // Tokenize a card in-browser. The PAN goes straight to Authorize.net; only the
  // returned opaque token comes back here. The number never reaches our server.
  function dispatchAccept(cfg, cardData) {
    return loadAcceptJs().then(function (Accept) {
      return new Promise(function (resolve, reject) {
        if (!Accept || typeof Accept.dispatchData !== 'function') { reject(new Error('Accept.js unavailable')); return; }
        Accept.dispatchData(
          { authData: { clientKey: cfg.clientKey, apiLoginID: cfg.apiLoginId }, cardData: cardData },
          function (response) {
            if (response && response.messages && response.messages.resultCode === 'Ok' && response.opaqueData) {
              resolve(response.opaqueData);
            } else {
              var msg = response && response.messages && response.messages.message && response.messages.message[0];
              reject(new Error(msg ? msg.text : 'The card could not be tokenized.'));
            }
          }
        );
      });
    });
  }

  function parseExp(raw) {
    var m = String(raw || '').match(/^(\d{1,2})\s*\/\s*(\d{2,4})$/);
    if (!m) return { month: '', year: '' };
    var month = m[1].length === 1 ? '0' + m[1] : m[1];
    var year = m[2].length === 2 ? '20' + m[2] : m[2];
    return { month: month, year: year };
  }

  function saveCard() {
    var panEl = document.getElementById('card-pan');
    var expEl = document.getElementById('card-exp');
    var cvvEl = document.getElementById('card-cvv');
    var pan = ((panEl && panEl.value) || '').replace(/[ -]/g, '');
    var expRaw = (expEl && expEl.value.trim()) || '';
    var cvv = ((cvvEl && cvvEl.value) || '').trim();
    // The number never leaves this box as plaintext: clear it right away.
    if (panEl) panEl.value = '';
    if (cvvEl) cvvEl.value = '';

    var cfg = uiLib.acceptConfig ? uiLib.acceptConfig() : null;
    var live = uiLib.dataMode() === 'live';

    // Real Accept.js path: tokenize in-browser, then POST only the opaque token.
    if (cfg && live && uiLib.token() && pan.length >= 12) {
      var exp = parseExp(expRaw);
      toast('ok', 'Tokenizing the card with the Authorize.net sandbox…');
      dispatchAccept(cfg, { cardNumber: pan, month: exp.month, year: exp.year, cardCode: cvv })
        .then(function (opaqueData) {
          store.card = { brand: 'Card', exp: expRaw || store.card.exp, token: String(opaqueData.dataValue || '').slice(0, 12) + '…' };
          ui.cardOpen = false;
          save();
          return uiLib.api('/v1/payment-profiles/accept', {
            method: 'POST',
            body: { opaqueData: opaqueData, methodType: 'card' },
          });
        })
        .then(function (res) {
          if (!res) return;
          if (res.offline) toast('bad', 'Token made. The sandbox API is offline. The card number was not stored.');
          else if (!res.ok) toast('ok', 'Token sent. The sandbox did not store a profile. Nothing was charged.');
          else if (res.body && res.body.stored) toast('ok', 'Card stored in the sandbox vault. The card number was not stored here. Nothing was charged.');
          else toast('ok', 'Accept.js sandbox token sent. Nothing was charged.');
          render();
        })
        .catch(function (err) {
          toast('bad', 'The card could not be tokenized (' + ((err && err.message) || 'try again') + '). The card number was not stored.');
        });
      return;
    }

    // Fallback: fixture token, so the preview works without Accept.js config.
    var opaque = 'sandbox-accept-preview';
    store.card = { brand: 'Visa', exp: expRaw || store.card.exp, token: opaque };
    ui.cardOpen = false;
    save();
    if (!live) {
      toast('ok', 'Sandbox token saved. The card number was not stored.');
      return;
    }
    if (!uiLib.token()) {
      toast('ok', 'Sandbox token saved on this device. Sign in to send the Accept.js token. The card number was not stored.');
      return;
    }
    uiLib.api('/v1/payment-profiles/accept', {
      method: 'POST',
      body: { opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: opaque }, methodType: 'card' },
    }).then(function (res) {
      if (res.offline) toast('bad', 'Token saved on this device. The sandbox API is offline. The card number was not stored.');
      else if (!res.ok) toast('ok', 'Token saved on this device. The sandbox did not store a profile. Nothing was charged.');
      else toast('ok', 'Accept.js sandbox token sent. Nothing was charged.');
    });
  }

  function placeOrder(who) {
    if (!ui.cart.length) { toast('bad', 'Add an item first.'); return; }
    if (who.role === 'parent') { toast('bad', 'Tap a student first, then place the order for them.'); return; }
    var shippingCents = 0;
    var address = null;
    var pickup = null;
    if (ui.fulfill === 'ship_to_home') {
      address = readAddress();
      if (!address.line1 || !address.city || !/^[A-Z]{2}$/.test(address.region) || !/^[0-9]{5}$/.test(address.postal)) {
        toast('bad', 'Add a street, city, state, and ZIP.');
        return;
      }
      shippingCents = data.shippingCents;
    } else pickup = ui.pickupSchool;
    var lines = ui.cart.map(function (line) {
      var item = findItem(line.sku);
      return { name: item.name, variant: line.variant, qty: line.qty, lineCents: item.priceCents * line.qty };
    });
    var subtotal = lines.reduce(function (sum, line) { return sum + line.lineCents; }, 0);
    store.orders.unshift({
      id: 'local-' + Date.now(),
      personId: who.id,
      lines: lines,
      fulfillmentMethod: ui.fulfill,
      pickupLocationId: pickup,
      shippingAddress: address,
      shippingCents: shippingCents,
      trackingNumber: null,
      fulfillmentStatus: 'ordered',
      subtotalCents: subtotal,
      totalCents: subtotal + shippingCents,
    });
    ui.cart = [];
    save();
    var local = ui.fulfill === 'studio_pickup'
      ? 'Preview order placed for pickup at ' + uiLib.school(pickup).name + '. Nothing was charged.'
      : 'Preview order placed to ship. Nothing was charged.';
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      toast('ok', local + (uiLib.dataMode() === 'live' ? ' Sign in to send it to the sandbox.' : ''));
      return;
    }
    var payload = {
      memberId: who.id,
      fulfillmentMethod: ui.fulfill,
      lines: uiLines(lines),
    };
    if (ui.fulfill === 'studio_pickup') payload.pickupLocationId = pickup;
    else payload.shippingAddress = address;
    uiLib.api('/v1/pro-shop/orders', { method: 'POST', body: payload }).then(function (res) {
      if (res.offline) toast('bad', 'Saved on this device. The sandbox API is offline. Nothing was charged.');
      else if (!res.ok || (res.body && res.body.charged !== false && res.body.charged !== undefined && res.body.chargesEnabled !== false)) {
        toast('ok', 'Saved on this device. The sandbox did not take this preview family. Nothing was charged.');
      } else toast('ok', 'Sandbox order saved. Nothing was charged.');
    });
  }

  function uiLines(lines) {
    return lines.map(function (line) {
      var item = catalog().filter(function (row) { return row.name === line.name; })[0];
      return { sku: item ? item.sku : line.name, variant: line.variant, qty: line.qty };
    });
  }

  function confirmParty(who) {
    var request = { locationId: ui.party.locationId, date: ui.party.date, time: ui.party.time };
    var claim = rules.claimPartySlot(store.parties, request);
    if (!claim.ok) { toast('bad', claim.reason); ui.partyStep = 2; return; }
    var page = window.CrmParties ? window.CrmParties.bookFromPreview({
      locationId: request.locationId,
      date: request.date,
      time: request.time,
      packageId: ui.party.packageId,
      hostName: 'Jordan Sample',
      hostEmail: 'jordan.sample@example.test',
      childName: who.first + ' ' + who.last,
      childAge: String(who.age || ''),
      hostMemberId: who.role === 'parent' ? '' : who.id,
    }) : null;
    store.parties.push({
      id: page ? page.id : 'party-' + Date.now(),
      locationId: request.locationId,
      date: request.date,
      time: request.time,
      packageId: ui.party.packageId,
      personId: who.id,
      status: 'booked',
      slug: page ? page.slug : '',
      publicUrl: page ? page.publicUrl : '',
    });
    save();
    ui.partyStep = 1;
    ui.party = { locationId: '', date: '', time: '', packageId: '' };
    ui.partyHost = page ? page.slug : '';
    toast('ok', page ? 'Party booked. The guest RSVP page is ready.' : 'Party booked. That time is now taken.');
  }

  function pullLive() {
    if (uiLib.dataMode() !== 'live') {
      ui.liveNote = '';
      ui.catalog = null;
      ui.billingLive = null;
      ui.cardOnFile = null;
      return;
    }
    ui.liveNote = 'Connecting to the live sandbox…';
    uiLib.api('/v1/health').then(function (health) {
      if (health.offline) {
        ui.liveNote = 'The sandbox API is offline. Showing the sample catalog. Nothing was charged.';
        ui.catalog = null;
        render();
        return;
      }
      if (health.ok && health.body && health.body.charges === false) ui.liveNote = 'Live sandbox. Charges are off.';
      else ui.liveNote = 'The sandbox answered. This page will not send a charge.';
      render();
    });
    uiLib.api('/v1/pro-shop/items').then(function (res) {
      if (res.offline || !res.ok || !res.body || !res.body.items) {
        ui.catalog = null;
        if (res.offline) ui.liveNote = 'The sandbox API is offline. Showing the sample catalog. Nothing was charged.';
        render();
        return;
      }
      ui.catalog = res.body.items.map(function (item) {
        return {
          sku: item.sku,
          name: item.name,
          brand: item.brand,
          category: item.category,
          description: item.description,
          priceCents: item.priceCents,
          variants: item.variants || [],
          fulfillmentModes: item.fulfillmentModes || [],
        };
      });
      ui.liveNote = res.body.charges === false ? 'Live sandbox catalog. Charges are off.' : 'Catalog loaded. This page will not send a charge.';
      render();
    });
    if (!uiLib.token()) return;
    uiLib.api('/v1/financials/summary?scope=all&period=month').then(function (res) {
      if (res.ok && res.body && res.body.tiles) { ui.billingLive = res.body; render(); }
    });
    uiLib.api('/v1/me/payment-method').then(function (res) {
      if (res.ok && res.body && res.body.methods) { ui.cardOnFile = res.body; render(); }
    });
    uiLib.api('/v1/pro-shop/orders').then(function (res) {
      if (!res.ok || !res.body || !res.body.orders) return;
      res.body.orders.forEach(function (order) {
        if (store.orders.some(function (row) { return row.id === order.id; })) return;
        store.orders.unshift({
          id: order.id,
          personId: store.personId,
          lines: (order.lines || []).map(function (line) { return { name: line.name, variant: line.variant, qty: line.qty, lineCents: line.lineCents }; }),
          fulfillmentMethod: order.fulfillmentMethod,
          pickupLocationId: order.pickupLocationId,
          shippingAddress: order.shippingAddress,
          shippingCents: order.shippingCents || 0,
          trackingNumber: order.trackingNumber,
          fulfillmentStatus: order.fulfillmentStatus,
          subtotalCents: order.subtotalCents || 0,
          totalCents: order.totalCents || 0,
        });
      });
      save();
      render();
    });
  }

  function tabFromHash() {
    var hash = String(location.hash || '').replace(/^#/, '');
    return TAB_IDS[hash] ? hash : '';
  }

  function bootTab() {
    var opened = tabFromHash();
    if (opened) ui.tab = opened;
    if (ui.tab === 'classes') ui.day = nextOpenDay(person());
    if (!location.hash) {
      try {
        history.replaceState({ memberTab: ui.tab }, '', location.pathname + location.search + '#' + ui.tab);
      } catch (err) { /* preview opened as a file */ }
    }
  }

  function onHash() {
    var tab = tabFromHash();
    if (!tab) return;
    if (tab === 'classes' && ui.tab !== 'classes') ui.day = nextOpenDay(person());
    ui.tab = tab;
    ui.more = false;
    ui.toast = null;
    render();
  }

  function goTab(tab) {
    if (tab === 'more') { ui.more = !ui.more; render(); return; }
    if (tab !== 'documents') ui.waiverScreen = '';
    if (!TAB_IDS[tab]) return;
    if (tab === 'classes' && ui.tab !== 'classes') ui.day = nextOpenDay(person());
    ui.tab = tab;
    ui.more = false;
    ui.toast = null;
    if (location.hash === '#' + tab) render();
    else location.hash = tab;
  }

  var memberParams = new URLSearchParams(location.search);
  if (memberParams.get('person')) store.personId = memberParams.get('person');
  if (memberParams.get('host')) {
    ui.partyHost = memberParams.get('host');
    ui.tab = 'parties';
  }
  if (window.CrmScheduler) window.CrmScheduler.use(window.CrmScheduler.ensureState(store.scheduleState));
  window.addEventListener('hashchange', onHash);
  window.addEventListener('storage', function () { store = uiLib.load(); render(); });
  bootTab();
  if (memberParams.get('day')) ui.day = memberParams.get('day');
  document.getElementById('app').addEventListener('click', onClick);
  if (uiLib.dataMode() === 'live') pullLive();
  document.getElementById('app').addEventListener('input', function (event) {
    if (event.target.id === 'msg-draft') ui.draft = event.target.value;
  });
  render();
})();
