/* Member and family portal. Sandbox preview. One tap switches the person. */

/*
 * CrmBelts — the member-facing belt catalog + icon renderer, a faithful JS mirror
 * of crm/src/rank.ts (the runtime authority). Three belt systems: taekwondo (ATA
 * Songahm), tigers, mini_tigers, plus a 'goninja' sentinel for the skill-level
 * brand that has no belt ladder. Pure/presentational: a rank is a record, nothing
 * here charges. Shared by member.js and profile-edit.js (window.CrmBelts), used
 * lazily at render time so load order does not matter.
 */
(function (root) {
  var PALETTE = {
    white: '#f1f5f9', orange: '#f97316', yellow: '#facc15', camo: '#557142',
    green: '#16a34a', purple: '#7c3aed', blue: '#2563eb', brown: '#7c4a2d',
    red: '#dc2626', black: '#141414',
  };
  var GOLD = '#f4c33a';
  var ORDINALS = ['', '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th'];

  function base() {
    return {
      recommended: false, decided: false, redblack: false, degree: null,
      stripeCount: null, starCount: null, starColor: null, mascot: null, pattern: null,
    };
  }
  function assign(a, b) { for (var k in b) if (Object.prototype.hasOwnProperty.call(b, k)) a[k] = b[k]; return a; }
  function rank(spec) { return assign(base(), spec); }

  var SONGAHM_COLORS = [
    { key: 'white', name: 'White', color: PALETTE.white, split: false },
    { key: 'orange', name: 'Orange', color: PALETTE.orange, split: false },
    { key: 'yellow', name: 'Yellow', color: PALETTE.yellow, split: false },
    { key: 'camo', name: 'Camo', color: PALETTE.camo, split: true },
    { key: 'green', name: 'Green', color: PALETTE.green, split: true },
    { key: 'purple', name: 'Purple', color: PALETTE.purple, split: true },
    { key: 'blue', name: 'Blue', color: PALETTE.blue, split: true },
    { key: 'brown', name: 'Brown', color: PALETTE.brown, split: true },
    { key: 'red', name: 'Red', color: PALETTE.red, split: true },
  ];
  function taekwondoRanks() {
    var out = [];
    SONGAHM_COLORS.forEach(function (c) {
      if (!c.split) { out.push(rank({ system: 'taekwondo', key: c.key, name: c.name, bandColor: c.color })); return; }
      out.push(rank({ system: 'taekwondo', key: c.key + '_recommended', name: c.name + ' · Recommended', bandColor: c.color, recommended: true }));
      out.push(rank({ system: 'taekwondo', key: c.key + '_decided', name: c.name + ' · Decided', bandColor: c.color, decided: true }));
    });
    out.push(rank({ system: 'taekwondo', key: 'red_black', name: 'Red / Black', bandColor: PALETTE.red, redblack: true }));
    for (var n = 1; n <= 9; n++) {
      out.push(rank({
        system: 'taekwondo', key: 'bb' + n, name: ORDINALS[n] + ' Degree Black Belt',
        bandColor: PALETTE.black, degree: n,
        stripeCount: n <= 4 ? n : null, starCount: n >= 5 ? n - 4 : null,
      }));
    }
    return out.map(function (r, i) { r.index = i; return r; });
  }

  var TIGER_STEPS = [
    { key: 'turtle', mascot: 'Turtle', pattern: 'Ara', color: PALETTE.white },
    { key: 'tiger', mascot: 'Tiger', pattern: 'Baeoh', color: PALETTE.orange },
    { key: 'cheetah', mascot: 'Cheetah', pattern: 'Cheeri', color: PALETTE.yellow },
    { key: 'lion', mascot: 'Lion', pattern: 'Raon', color: PALETTE.camo },
    { key: 'eagle', mascot: 'Eagle', pattern: 'Suri', color: PALETTE.green },
    { key: 'phoenix', mascot: 'Phoenix', pattern: 'Choa', color: PALETTE.purple },
    { key: 'dragon', mascot: 'Dragon', pattern: 'Mir', color: PALETTE.blue },
    { key: 'cobra', mascot: 'Cobra', pattern: 'Narsha', color: PALETTE.brown },
    { key: 'panther', mascot: 'Panther', pattern: 'Baron', color: PALETTE.red },
  ];
  function tigerRanks() {
    return TIGER_STEPS.map(function (s, i) {
      return rank({ system: 'tigers', index: i, key: s.key, name: s.mascot + ' / ' + s.pattern, bandColor: s.color, mascot: s.mascot, pattern: s.pattern });
    });
  }

  var MINI_STAR_COLORS = [
    { key: 'orange', name: 'Orange', color: PALETTE.orange },
    { key: 'yellow', name: 'Yellow', color: PALETTE.yellow },
    { key: 'green', name: 'Green', color: PALETTE.green },
    { key: 'purple', name: 'Purple', color: PALETTE.purple },
    { key: 'blue', name: 'Blue', color: PALETTE.blue },
    { key: 'red', name: 'Red', color: PALETTE.red },
  ];
  function miniTigerRanks() {
    return MINI_STAR_COLORS.map(function (s, i) {
      return rank({ system: 'mini_tigers', index: i, key: 'star_' + s.key, name: s.name + ' Star', bandColor: PALETTE.white, starColor: s.color, starCount: i + 1 });
    });
  }

  var CATALOG = { taekwondo: taekwondoRanks(), tigers: tigerRanks(), mini_tigers: miniTigerRanks() };
  var MAX_SELF_DELTA = 2;

  function ladder(system) { return CATALOG[system] ? CATALOG[system].map(function (r) { return assign({}, r); }) : []; }
  function rankByKey(system, key) {
    var list = CATALOG[system] || [];
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return assign({}, list[i]);
    return null;
  }
  function rankIndexOf(system, key) { var r = rankByKey(system, key); return r ? r.index : -1; }
  function nextRank(system, idx) { var list = CATALOG[system] || []; return list[idx + 1] ? assign({}, list[idx + 1]) : null; }

  // Mirror of projectedTestDate() in rank.ts. The dates and the rule live in ui/cycles.js.
  function projectedTest(system, currentIdx, promotedOn, asOf) {
    if (system === 'mini_tigers' || !nextRank(system, currentIdx) || !root.CrmCycles) return null;
    if (system === 'taekwondo' && currentIdx >= rankIndexOf('taekwondo', 'bb1')) return null;
    var test = root.CrmCycles.testFor(asOf, promotedOn);
    if (!test) return null;
    return { date: test.testFrom, weeksOut: Math.max(0, Math.ceil(root.CrmCycles.daysBetween(asOf, test.testFrom) / 7)) };
  }

  function prettyDate(iso) {
    try { return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); }
    catch (err) { return iso; }
  }

  // ---- Belt icon (simple straight-across colored band, inline SVG) -----------
  function starPath(cx, cy, r) {
    var pts = [];
    for (var i = 0; i < 10; i++) {
      var ang = (Math.PI / 5) * i - Math.PI / 2;
      var rad = i % 2 ? r * 0.42 : r;
      pts.push((cx + rad * Math.cos(ang)).toFixed(1) + ',' + (cy + rad * Math.sin(ang)).toFixed(1));
    }
    return 'M' + pts.join('L') + 'Z';
  }
  function isLight(hex) {
    var h = String(hex || '').replace('#', '');
    if (h.length !== 6) return false;
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 186;
  }
  // rank: a rankView-shaped object (may be synthetic). Returns an inline SVG string.
  function beltIcon(r, opts) {
    opts = opts || {};
    if (!r) return '';
    var band = r.bandColor || PALETTE.white;
    var stroke = isLight(band) ? '#94a3b8' : 'rgba(15,23,42,0.28)';
    var parts = [];
    // Base band.
    if (r.redblack) {
      parts.push('<rect x="6" y="15" width="74" height="18" fill="' + PALETTE.red + '"/>');
      parts.push('<rect x="80" y="15" width="74" height="18" fill="' + PALETTE.black + '"/>');
      parts.push('<rect x="6" y="15" width="148" height="18" rx="5" fill="none" stroke="' + stroke + '" stroke-width="1"/>');
    } else {
      parts.push('<rect x="6" y="15" width="148" height="18" rx="5" fill="' + band + '" stroke="' + stroke + '" stroke-width="1"/>');
    }
    // Songahm "Decided" — a black stripe near the tip.
    if (r.decided) parts.push('<rect x="124" y="15" width="12" height="18" fill="' + PALETTE.black + '"/>');
    // Black-belt gold stripes (1–4).
    if (r.stripeCount) {
      for (var s = 0; s < r.stripeCount; s++) {
        parts.push('<rect x="' + (112 + s * 9) + '" y="15" width="4" height="18" rx="1" fill="' + GOLD + '"/>');
      }
    }
    // Black-belt gold stars (5th–9th → 1..5).
    if (r.starCount && r.system === 'taekwondo') {
      for (var k = 0; k < r.starCount; k++) {
        parts.push('<path d="' + starPath(120 + k * 15, 24, 6) + '" fill="' + GOLD + '"/>');
      }
    }
    // Mini-tiger row of colored stars on the white band.
    if (r.starCount && r.system === 'mini_tigers') {
      var total = r.starCount;
      var startX = 80 - ((total - 1) * 16) / 2;
      for (var m = 0; m < total; m++) {
        parts.push('<path d="' + starPath(startX + m * 16, 24, 6.5) + '" fill="' + (r.starColor || PALETTE.orange) + '" stroke="#78350f" stroke-width="0.6"/>');
      }
    }
    var label = opts.alt || r.name || 'Belt';
    return '<svg class="belt-svg" viewBox="0 0 160 48" role="img" aria-label="' + String(label).replace(/"/g, '') + ' belt">' + parts.join('') + '</svg>';
  }

  // ---- System + rank resolution from a preview person -----------------------
  var TKD_SOLID = { white: 'white', orange: 'orange', yellow: 'yellow' };
  var TKD_SPLIT = { camo: 1, green: 1, purple: 1, blue: 1, brown: 1, red: 1 };
  function systemOf(who) {
    if (!who || who.role === 'parent') return null;
    if (who.beltSystem) {
      var b = String(who.beltSystem).toLowerCase();
      if (b === 'goninja') return 'goninja';
      if (CATALOG[b]) return b;
      if (b === 'songahm' || b === 'tkd') return 'taekwondo';
      if (b === 'tiger') return 'tigers';
      if (b === 'mini_tiger' || b === 'mini') return 'mini_tigers';
    }
    var pc = String(who.programCode || '').toLowerCase();
    if (pc === 'goninja') return 'goninja';
    if (pc === 'mini_tiger') return 'mini_tigers';
    if (pc === 'tiger') return 'tigers';
    if (pc === 'songahm') return 'taekwondo';
    if (who.beltRank === 'all') return 'goninja';
    return 'taekwondo';
  }
  function resolveKey(system, who) {
    if (!system || system === 'goninja' || !CATALOG[system]) return null;
    if (who && who.rankKey && rankByKey(system, who.rankKey)) return who.rankKey;
    var id = String((who && who.rankId) || '').toLowerCase();
    if (system === 'taekwondo') {
      if (id === 'black') return 'bb1';
      if (id === 'redblack' || id === 'red_black' || id === 'red/black') return 'red_black';
      if (TKD_SOLID[id]) return id;
      if (TKD_SPLIT[id]) return id + '_recommended';
      return 'white';
    }
    if (system === 'tigers') return rankByKey('tigers', id) ? id : 'turtle';
    if (system === 'mini_tigers') return ''; // pre-first-star white belt
    return null;
  }
  function syntheticWhite(system, label) {
    return rank({ system: system, index: -1, key: '', name: label || 'White Belt', bandColor: PALETTE.white });
  }

  // Build a GET /v1/members/:id/rank-shaped state for a preview person.
  // opts.live = a live rank body (preferred); opts.pending = { toKey } self-report.
  function stateFor(who, opts) {
    opts = opts || {};
    var asOf = opts.today || new Date().toISOString().slice(0, 10);
    if (opts.live && opts.live.system) {
      var lv = opts.live;
      return {
        system: lv.system, hasLadder: true,
        verified: lv.verified, selfReported: lv.selfReported || null, nextRank: lv.nextRank || null,
        projectedTestDate: lv.projectedTestDate || null, projectedTestWeeksOut: lv.projectedTestWeeksOut || null,
        stripesEarned: lv.stripesEarned || 0, pendingRequests: lv.pendingRequests || [], live: true,
      };
    }
    var system = systemOf(who);
    var stripes = (who && (who.stripes != null ? who.stripes : who.stripesEarned)) || 0;
    if (!system || system === 'goninja') {
      return {
        system: system || null, hasLadder: false,
        verified: syntheticWhite('goninja', 'Go Ninja'), selfReported: null, nextRank: null,
        projectedTestDate: null, projectedTestWeeksOut: null, stripesEarned: stripes, pendingRequests: [], live: false,
      };
    }
    var vKey = resolveKey(system, who);
    var verified = vKey ? rankByKey(system, vKey) : (system === 'mini_tigers' ? syntheticWhite('mini_tigers') : rankByKey(system, 'white'));
    var vIdx = verified ? verified.index : -1;
    // A local pending self-report drives the projection (verified does not move).
    var selfReported = null, projIdx = vIdx;
    if (opts.pending && opts.pending.toKey != null) {
      selfReported = opts.pending.toKey === '' ? syntheticWhite(system) : rankByKey(system, opts.pending.toKey);
      if (selfReported) projIdx = selfReported.index;
    }
    var proj = projectedTest(system, projIdx, who && who.lastPromotionOn, asOf);
    return {
      system: system, hasLadder: true,
      verified: verified, selfReported: selfReported, nextRank: nextRank(system, projIdx),
      projectedTestDate: proj ? proj.date : null, projectedTestWeeksOut: proj ? proj.weeksOut : null,
      stripesEarned: stripes, pendingRequests: [], live: false,
    };
  }

  // Ranks a member may self-correct to (within ±MAX_SELF_DELTA of verified, current excluded).
  function pickOptions(system, verifiedIdx) {
    var list = CATALOG[system] || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var d = i - verifiedIdx;
      if (d === 0) continue;
      if (Math.abs(d) > MAX_SELF_DELTA) continue;
      out.push(assign({ delta: d }, list[i]));
    }
    return out;
  }

  root.CrmBelts = {
    PALETTE: PALETTE, MAX_SELF_DELTA: MAX_SELF_DELTA,
    ladder: ladder, rankByKey: rankByKey, rankIndexOf: rankIndexOf, nextRank: nextRank,
    projectedTest: projectedTest, prettyDate: prettyDate,
    beltIcon: beltIcon, systemOf: systemOf, resolveKey: resolveKey, stateFor: stateFor, pickOptions: pickOptions,
  };
})(typeof window !== 'undefined' ? window : this);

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
    contentLib: null,       // live rank-gated content items
    contentLibLoaded: false,
    practice: null,         // GET /v1/members/:id/resources
    practiceFor: '',
    practiceLoading: false,
    sizes: {},
    category: 'All',
    fulfill: 'studio_pickup',
    pickupSchool: 'waunakee',
    address: { line1: '100 Sample Lane', city: 'Waunakee', region: 'WI', postal: '53597' },
    partyStep: 1,
    partyHost: '',
    party: { locationId: '', date: '', time: '', packageId: '', slotId: '', guestCount: 0, addons: [], clientKey: '', waiverOk: false },
    partyCatalogLive: null, // GET /v1/public/party-booking/options for the chosen Go Ninja school
    partyBooking: null,     // last live booking result (POST /book → /complete)
    partyBusy: false,       // a live /book call is in flight
    referLive: null,        // GET /v1/referrals/invites (live invites + reward state)
    referBusy: false,       // a live referral invite POST is in flight
    day: store.today,
    cardOpen: false,
    draft: '',
    catalog: null,
    focusEvent: '',
    liveNote: 'Live sandbox. Charges are off.',
    signOpen: false,
    billingLive: null,
    memberBilling: null,   // GET /v1/me/billing: { items, balance, cardsOnFile }
    payPreview: null,      // last POST /v1/me/billing/pay preview result
    product: '',          // Pro Shop: open product detail (sku), '' = storefront grid
    rankPanel: null,      // Update My Rank: person id whose picker is open, else null
    rankPick: '',         // the rank key currently selected in the picker
    rankPending: {},      // preview self-reports by person id: { toKey, at }
    rankLive: {},         // live GET /v1/members/:id/rank bodies by person id
    classPick: {},        // "Who's coming?" checked members by class id (family multi-book)
    eventPick: {},        // "Who's coming?" checked members by event id (family multi-register)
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
      ['pulse', 'Class check', 'star'],
    ]],
  ];
  var TAB_IDS = {
    home: 1, classes: 1, events: 1, profile: 1, documents: 1,
    shop: 1, practice: 1, billing: 1, upgrade: 1, parties: 1, messages: 1, family: 1, compete: 1, pulse: 1,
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
      // Signed in for real, only orders the school saved. Not ones left on this device.
      if (shopAtDesk() && !/^[0-9a-f-]{36}$/i.test(order.id)) return false;
      if (who.role === 'parent') return true;
      return order.personId === who.id;
    });
  }

  function chicagoParts(iso) {
    try {
      var dt = new Date(iso);
      var date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dt);
      var time = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false }).format(dt);
      return { date: date, time: time };
    } catch (err) {
      return { date: String(iso || '').slice(0, 10), time: '00:00' };
    }
  }

  function mapLiveSession(row) {
    var start = chicagoParts(row.startsAt);
    var end = chicagoParts(row.endsAt || row.startsAt);
    var programCode = String(row.program || '');
    var goninja = String(row.locationId || '').indexOf('goninja') === 0 || programCode === 'goninja';
    return {
      id: row.id,
      date: start.date,
      time: start.time,
      dur: 60,
      title: row.title,
      program: goninja ? 'Go Ninja' : 'Taekwondo',
      belts: 'all',
      locationId: row.locationId,
      eligibleMemberIds: Array.isArray(row.eligibleMemberIds) ? row.eligibleMemberIds : null,
      capacity: Number(row.capacity) || 0,
      booked: Number(row.bookedCount) || 0,
      waitlist: Number(row.waitlistCount) || 0,
      status: row.status,
      live: true,
    };
  }

  function weekClasses() {
    if (uiLib.dataMode() === 'live' && ui.liveSessions) {
      var monday = rules.mondayOf(ui.day);
      var sunday = rules.addDays(monday, 6);
      return ui.liveSessions.filter(function (cls) { return cls.date >= monday && cls.date <= sunday; });
    }
    return rules.classesForWeek(rules.mondayOf(ui.day)).concat(store.duplicated || []);
  }

  function nextOpenDay(who) {
    var monday = rules.mondayOf(store.today);
    var rows = rules.classesForWeek(monday).concat(rules.classesForWeek(rules.addDays(monday, 7)));
    var fit = rows.filter(function (cls) { return rules.classFits(who, cls) && cls.date >= store.today; });
    fit.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    return fit[0] ? fit[0].date : store.today;
  }

  function catalog() { return ui.catalog || (uiLib.dataMode() === 'live' ? [] : data.catalog); }

  function blackBeltRank(row) {
    var rank = String((row && row.beltRank) || '').toLowerCase();
    var name = String((row && (row.belt || row.rank || row.rankName)) || '').toLowerCase();
    var key = String((row && (row.rankKey || row.rankId || row.canonicalRankId)) || '').toLowerCase();
    var text = (rank + ' ' + name).replace(/[_/]+/g, ' ');
    if (rank === 'black') return true;
    if (/(^|[.\s_-])bb\d/.test(key) || key === 'black' || key === 'red_black' || key === 'black_black' || key.indexOf('red_black') >= 0) return true;
    if ((/\bblack stripe\b/.test(text) || /\bblack solid\b/.test(text)) && !/\bblack belt\b/.test(text) && key !== 'black_black') return false;
    if (/\bred\s+black\b/.test(text) || /\bblack belt\b/.test(text) || /\bdegree black\b/.test(text)) return true;
    if (name === 'black' || rank === 'black belt') return true;
    if (/\b\d+(st|nd|rd|th)\s+dan\b/.test(text)) return true;
    return false;
  }
  function beltOf(row) {
    if (!row || row.role === 'parent') return 'belt-parent';
    var name = String(row.belt || row.rank || row.rankName || '').toLowerCase();
    if (blackBeltRank(row)) return 'belt-black';
    if (name === 'yellow') return 'belt-yellow';
    if (name === 'white' || name === 'new') return 'belt-white';
    if (name === 'green') return 'belt-green';
    if (/\bgold\b/.test(name)) return 'belt-rank-gold';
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
      '<header class="appbar"><div class="brand-row"><span class="brand-lockup" role="img" aria-label="LVLUP Martial Arts"></span>' + (who.program === 'Go Ninja' ? uiLib.logo('go') : '') + '</div><div class="appbar-meta">' + (who.program === 'Go Ninja' ? 'Go Ninja' : 'Family') + '</div></header>' +
      '<div class="layout"><nav class="sidebar" aria-label="Sections">' + sideNav() + '</nav><main class="main">' +
      switcher() + uiLib.toast(ui.toast) + body(who) +
      '</main></div>' + bottom() + sheet() + rankSheet() +
      '</div></div>';
    if (window.CrmWaivers) window.CrmWaivers.mount(document);
    if (window.CrmShopCustom) window.CrmShopCustom.mount(document);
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
    if (ui.tab === 'pulse' && window.CrmPulse) return window.CrmPulse.memberPage(memberPulseCtx(who));
    return home(who);
  }

  function upcomingTournaments(who) {
    // From the same list the Events tab shows, so every card deep-links to a
    // real entry there.
    return portalEvents(who).filter(function (ev) {
      return ev.eventType === 'tournament' && ev.date >= store.today;
    }).sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
  }

  function memberPulseCtx(who) {
    var monday = rules.mondayOf(store.today);
    var classes = rules.classesForWeek(monday).concat(
      rules.classesForWeek(rules.addDays(monday, -7)),
      rules.classesForWeek(rules.addDays(monday, 7)),
      store.duplicated || []
    );
    return {
      esc: esc,
      store: store,
      today: store.today,
      person: who,
      classes: classes,
      bookings: store.bookings || [],
      schoolName: function (id) { return uiLib.school(id).name; },
      save: save,
      refresh: render,
      toast: toast,
      addDays: rules.addDays,
      prettyDate: rules.prettyDate,
      prettyTime: rules.prettyTime,
    };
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
    // Live invites (GET /v1/referrals/invites) replace the sample friend list when
    // present. The invite form POSTs a real referral invite; the backend records it
    // charge-free and only sends it when REFERRAL_ENABLED is on (gated off here).
    var liveInvites = uiLib.dataMode() === 'live' && ui.referLive && ui.referLive.invites;
    var friendRows = liveInvites
      ? ui.referLive.invites.map(function (row) {
          return '<p class="meta">' + esc(row.contact) + ' · ' + esc(referStatusLabel(row)) + '</p>';
        }).join('')
      : (card.friends || []).map(function (row) {
          return '<p class="meta">' + esc(row.name) + ' · ' + esc(row.status) + '</p>';
        }).join('');
    var inviteForm = uiLib.dataMode() === 'live'
      ? '<label>Invite a friend by email<input id="refer-email" type="email" autocomplete="off" placeholder="friend@example.test"></label>' +
        '<button type="button" class="big primary" data-act="refer-invite"' + (ui.referBusy ? ' disabled' : '') + '>' + (ui.referBusy ? 'Sending…' : 'Send invite') + '</button>' +
        '<p class="meta">' + (ui.referLive && ui.referLive.referralEnabled ? 'Invites are sent by email.' : 'Preview only — the invite is recorded but nothing is sent while referrals are gated off.') + '</p>'
      : '';
    var refer = '<article class="card" data-refer-card="true"><h3>Refer a Friend</h3><p>When a new student joins LVLUP with your link and their first tuition payment goes through, your next tuition payment is free.</p>' +
      '<p><strong>' + esc(card.code) + '</strong></p><p class="meta">' + esc(card.shareUrl) + '</p>' + share +
      friendRows + inviteForm + '</article>';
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
    var holdCard = (window.CrmUi && window.CrmUi.membershipHoldHtml) ? window.CrmUi.membershipHoldHtml(who.membershipHold) : '';
    var attention = cardDue + waiverHome;
    var attnBlock = attention ? '<h2 class="attn-head">Needs your attention</h2>' + attention : '';
    var pulseHome = (window.CrmPulse && who.role !== 'parent') ? window.CrmPulse.homeCard(memberPulseCtx(who)) : '';
    return '<h1>Hi, ' + esc(who.first) + '</h1>' + gate + '<p class="lede">Here is what to do next.</p>' + holdCard + attnBlock + pulseHome +
      banners + nextHtml + (who.role !== 'parent' ? beltStrip(who) : '') + readyHtml + picksHtml('home') + refer +
      '<div class="tiles">' +
      tile('classes', 'Book a Class', 'See this week') +
      tile('practice', 'Practice Videos', who.program === 'Go Ninja' ? 'Coming soon' : rules.cycleTheme(store.today)) +
      tile('shop', 'Pro Shop', shopAtDesk() ? 'See gear and sizes' : 'Pickup or ship') +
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

  // ---- Belt progression + rank self-update (window.CrmBelts is the catalog) ----
  // The projection is wired to the GET /v1/members/:id/rank shape: live data when
  // the sandbox answered for this member, otherwise derived from the sample person.
  // A member self-correction is pending an instructor's confirm; the verified belt
  // does not move. Nothing here charges.
  var belts = window.CrmBelts;

  function brandName(who) { return who && who.program === 'Go Ninja' ? 'Go Ninja' : 'LVLUP'; }
  function brandClass(who) { return who && who.program === 'Go Ninja' ? 'brand-go' : 'brand-lvlup'; }

  function beltState(who) {
    if (!belts || !who || who.role === 'parent') return null;
    return belts.stateFor(who, {
      today: store.today,
      live: ui.rankLive[who.id] || null,
      pending: ui.rankPending[who.id] || null,
    });
  }

  function fmtTestDate(iso) {
    if (!iso) return '';
    var test = window.CrmCycles.nextTest(iso);
    if (test && test.testFrom === iso) return window.CrmCycles.testLabel(test);
    try { return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); }
    catch (err) { return iso; }
  }

  function beltCell(rank, cls, caption) {
    return '<div class="belt-cell ' + cls + '">' + belts.beltIcon(rank) + '<strong>' + esc(rank && rank.name ? rank.name : '—') + '</strong><small>' + esc(caption) + '</small></div>';
  }

  function pendingNote(state, who) {
    var pend = (state.pendingRequests && state.pendingRequests[0]) || null;
    var selfName = state.selfReported ? state.selfReported.name : (pend && pend.toRank ? pend.toRank : '');
    if (!selfName) return '';
    return '<div class="rank-pending" role="status"><span class="rank-pending-dot"></span>' +
      'You reported <strong>' + esc(selfName) + '</strong> — pending ' + esc(who.first) + '’s instructor confirming. ' +
      'The belt on file does not change until then.</div>';
  }

  // The Home "Your next {brand}" belt-progression strip.
  function beltStrip(who) {
    var state = beltState(who);
    if (!state) return '';
    var head = '<div class="belt-strip-head"><span class="kicker">Your next ' + esc(brandName(who)) + '</span>' +
      (state.hasLadder ? '<button type="button" class="textbtn rank-edit" data-act="rank-open" data-id="' + esc(who.id) + '">Update My Rank</button>' : '') +
      '</div>';
    if (!state.hasLadder) {
      // Go Ninja and other no-ladder brands: skill levels, no belt test ETA.
      return '<section class="belt-strip ' + brandClass(who) + '">' + head +
        '<div class="belt-progress solo">' + beltCell(state.verified, 'belt-now', 'Go Ninja levels') + '</div>' +
        '<p class="belt-eta quiet">Go Ninja progresses by skill level. Your coach sets the next level.</p></section>';
    }
    if (!state.nextRank) {
      return '<section class="belt-strip ' + brandClass(who) + '">' + head +
        '<div class="belt-progress solo">' + beltCell(state.verified, 'belt-now', 'Current belt') + '</div>' +
        '<p class="belt-eta">🎉 Top of the ladder. Degree tests are set by your instructor.</p>' + pendingNote(state, who) + '</section>';
    }
    return '<section class="belt-strip ' + brandClass(who) + '">' + head +
      '<div class="belt-progress">' +
        beltCell(state.verified, 'belt-now', 'Current belt') +
        '<span class="belt-arrow" aria-hidden="true">›</span>' +
        beltCell(state.nextRank, 'belt-next', 'Next belt') +
      '</div>' +
      (state.projectedTestDate ? '<p class="belt-eta">🥋 Next belt test · <strong>' + esc(fmtTestDate(state.projectedTestDate)) + '</strong></p>' : '') +
      pendingNote(state, who) + '</section>';
  }

  // The fuller belt card for the Progress tab.
  function rankCard(who) {
    var state = beltState(who);
    if (!state) return '';
    var stripes = '';
    if (who.stripesNeed) {
      var pct = Math.round((Math.min(who.stripes || 0, who.stripesNeed) / Math.max(1, who.stripesNeed)) * 100);
      stripes = '<p>' + esc(who.stripes || 0) + ' of ' + esc(who.stripesNeed) + ' stripes toward the next belt</p>' +
        '<div class="bar"><span style="width:' + pct + '%"></span></div>' +
        (who.classesNeed ? '<p class="meta">' + esc(who.classes || 0) + ' of ' + esc(who.classesNeed) + ' classes on this stripe</p>' : '');
    }
    var nextLine = state.hasLadder && state.nextRank
      ? '<div class="belt-next-row">' + belts.beltIcon(state.nextRank) + '<div><strong>Next · ' + esc(state.nextRank.name) + '</strong>' +
        (state.projectedTestDate ? '<div class="meta">Next belt test ' + esc(fmtTestDate(state.projectedTestDate)) + '</div>' : '') + '</div></div>'
      : (state.hasLadder ? '<p class="meta">🎉 Top of the ladder — degree tests are set by your instructor.</p>'
        : '<p class="meta">Go Ninja progresses by skill level. Your coach sets the next level.</p>');
    var editBtn = state.hasLadder
      ? '<button type="button" class="big" data-act="rank-open" data-id="' + esc(who.id) + '">Update My Rank</button>'
      : '';
    return '<div class="card belt-card ' + brandClass(who) + '"><h3>Belt progress</h3>' +
      '<div class="belt-hero">' + belts.beltIcon(state.verified) + '<div><strong>' + esc(state.verified.name) + '</strong><small>Current belt on file</small></div></div>' +
      stripes + nextLine + pendingNote(state, who) + editBtn + '</div>' + memberBlackBelt(who);
  }

  function memberBlackBelt(who) {
    if (!who || who.role === 'parent') return '';
    var live = ui.rankLive && ui.rankLive[who.id] && ui.rankLive[who.id].blackBelt;
    var progression = live && live.progression;
    if (!progression && window.CrmRankEvents && window.CrmRankEvents.countsTournamentCredit) {
      var canon = window.CrmRankEvents.canonicalForPerson(who);
      if (!window.CrmRankEvents.countsTournamentCredit(canon)) return '';
      var bag = (store.blackBeltProgress && store.blackBeltProgress[who.id]) || window.CrmRankEvents.sampleBlackBeltProgress(who.id);
      progression = window.CrmRankEvents.blackBeltEligibility({
        canonicalId: canon,
        asOf: store.today,
        rankStartedOn: who.lastPromotionOn || who.rankStartedOn || '',
        progress: bag,
      });
      if (!progression.tracked) return '';
      if (window.CrmRankEvents.blackBeltReadOnlyHtml) {
        return window.CrmRankEvents.blackBeltReadOnlyHtml({
          esc: esc,
          canonicalId: canon,
          asOf: store.today,
          rankStartedOn: who.lastPromotionOn || '',
          progress: bag,
          progression: progression,
        });
      }
    }
    if (!progression || !progression.tracked && progression.status !== 'set_with_instructor') return '';
    if (progression.status === 'set_with_instructor') {
      return '<section class="card" id="bb-eligibility"><h2>Black belt eligibility</h2><p><strong>Set with instructor</strong></p></section>';
    }
    var time = progression.timeInRank || {};
    var target = progression.pointsTarget ? ' / ' + progression.pointsTarget : '';
    var badge = progression.badge ? ' <span class="bb-badge">' + esc(progression.badge) + '</span>' : '';
    var items = (progression.items || []).map(function (item) {
      if (item.kind === 'note') return '<li class="meta">' + esc(item.label) + '</li>';
      return '<li>' + (item.met ? '✓' : '○') + ' ' + esc(item.label) + (item.detail ? ' <span class="meta">' + esc(item.detail) + '</span>' : '') + '</li>';
    }).join('');
    return '<section class="card" id="bb-eligibility"><h2>Black belt eligibility</h2>' +
      '<p>' + esc(time.label || '') + (time.earliest ? ' <span class="meta">Earliest ' + esc(time.earliest) + '</span>' : '') + '</p>' +
      '<p><strong>' + esc(progression.points) + target + ' pts</strong>' + badge + '</p>' +
      '<ul class="cycle-list">' + items + '</ul></section>';
  }

  // The "Update My Rank" sheet: pick a rank within ±2 of the verified rank.
  function rankSheet() {
    if (!ui.rankPanel || !belts) return '';
    var who = uiLib.person(ui.rankPanel);
    var state = beltState(who);
    if (!state || !state.hasLadder || !state.verified) return '';
    var verifiedIdx = state.verified.index != null ? state.verified.index
      : belts.rankIndexOf(state.system, state.verified.key);
    var options = belts.pickOptions(state.system, verifiedIdx);
    var rows = options.map(function (opt) {
      var on = ui.rankPick === opt.key ? ' on' : '';
      var tag = opt.delta > 0 ? '+' + opt.delta : String(opt.delta);
      return '<button type="button" class="rank-opt' + on + '" data-act="rank-pick" data-key="' + esc(opt.key) + '">' +
        belts.beltIcon(opt) + '<span class="rank-opt-name">' + esc(opt.name) + '</span>' +
        '<span class="rank-opt-delta ' + (opt.delta > 0 ? 'up' : 'down') + '">' + esc(tag) + '</span></button>';
    }).join('');
    var ready = ui.rankPick && options.some(function (o) { return o.key === ui.rankPick; });
    return '<div class="sheet rank-sheet"><div class="panel"><h2>Update ' + esc(who.first) + '’s rank</h2>' +
      '<div class="rank-current"><span class="meta">On file now</span><div class="belt-hero">' + belts.beltIcon(state.verified) + '<strong>' + esc(state.verified.name) + '</strong></div></div>' +
      '<p class="lede">Pick the belt you believe is correct, within two ranks either way. Bigger changes go through your instructor. Your instructor confirms before the belt on file changes — nothing is charged.</p>' +
      '<div class="rank-opts">' + (rows || '<p class="quiet">No nearby ranks to pick.</p>') + '</div>' +
      '<div class="stack"><button type="button" class="big primary" data-act="rank-submit" data-id="' + esc(who.id) + '"' + (ready ? '' : ' disabled') + '>Send to my instructor</button>' +
      '<button type="button" class="textbtn" data-act="rank-close">Cancel</button></div></div></div>';
  }

  // Submit a member self-correction. Records it locally as pending (the verified
  // belt does NOT move — an instructor confirms), and best-effort posts to the
  // gated sandbox endpoint when live. Never charges.
  function submitRank(id) {
    if (!belts) return;
    var who = uiLib.person(id);
    var state = beltState(who);
    if (!state || !state.hasLadder) { toast('bad', 'This program has no belt ladder to update.'); return; }
    var key = ui.rankPick;
    if (!key && key !== '') { toast('bad', 'Pick a belt first.'); return; }
    var picked = belts.rankByKey(state.system, key);
    var label = picked ? picked.name : 'that belt';
    ui.rankPending[id] = { toKey: key, at: Date.now() };
    ui.rankPanel = null;
    ui.rankPick = '';
    if (uiLib.dataMode() === 'live' && uiLib.token()) {
      render();
      uiLib.api('/v1/members/' + encodeURIComponent(id) + '/rank/correct', { method: 'POST', body: { toRank: key } }).then(function (res) {
        if (res.offline) toast('ok', 'Saved on this device. The sandbox is offline — your instructor still confirms before the belt changes. Nothing was charged.');
        else if (res.status === 503) toast('ok', 'Noted for ' + who.first + '. Rank self-service is off on the sandbox, so this stays a preview. Your instructor confirms before the belt changes.');
        else if (!res.ok) toast('ok', 'Noted for ' + who.first + '. The sandbox did not take it (preview ids are not live). Your instructor confirms before the belt changes.');
        else toast('ok', 'Sent to ' + who.first + '’s instructor. The belt on file does not change until they confirm. Nothing was charged.');
      });
      return;
    }
    toast('ok', 'Sent ' + label + ' to ' + who.first + '’s instructor. The belt on file does not change until they confirm. Nothing was charged.');
  }

  function holdCtx(who) {
    return { esc: esc, api: uiLib.api, live: uiLib.dataMode() === 'live', today: store.today, who: who, render: render, toast: toast };
  }

  function profile(who) {
    var contacts = store.contacts.filter(function (row) { return row.personId === who.id; });
    // The class bar runs on practice numbers, so a real family does not see it.
    var credits = uiLib.dataMode() !== 'live' && window.CrmScheduler && who.role !== 'parent' ? window.CrmScheduler.progressHtml(who, store.today, esc) : '';
    var compete = who.role !== 'parent' && window.CrmCompete ? window.CrmCompete.entryCard(who, esc) : '';
    var progress = who.role === 'parent' ? '' :
      credits + rankCard(who) + compete;
    var isStudent = who.role !== 'parent';
    var head = isStudent
      ? '<h1>' + esc(who.first) + '’s progress</h1><p class="lede">Belt, class credits, and what’s next. Tap a person up top to switch.</p>'
      : '<h1>My family</h1><p class="lede">Tap a person at the top to switch. This page follows them.</p>';
    return head +
      progress +
      (window.CrmMyHold ? window.CrmMyHold.html(holdCtx(who)) : '') +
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

  // A masked payment method from /v1/me/billing, rendered read-only.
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

  // The read-only "Card on file" card: the masked methods when the server answered,
  // otherwise the sample card outside live mode.
  function cardOnFileCard() {
    var live = uiLib.dataMode() === 'live';
    var open = live ? '' : '<button type="button" class="big" data-act="card-open">Update payment method</button>';
    // Prefer the member-scoped masked cards from GET /v1/me/billing when present.
    var mb = ui.memberBilling;
    if (mb && mb.cardsOnFile && mb.cardsOnFile.length) {
      var lines = mb.cardsOnFile.map(maskedMethodLine).join('');
      return '<div class="card"><h3>Card on file</h3>' + lines +
        '<p class="meta">The card number is never stored here.</p>' + open + '</div>';
    }
    if (live) return '<div class="card"><h3>Card on file</h3><p class="quiet">No card on file.</p></div>';
    var card = store.card;
    return '<div class="card"><h3>Card on file</h3><p>' + esc(card.brand) + (card.exp ? ' · ' + esc(card.exp) : '') + '</p><p class="meta">Token ' + esc(card.token) + '</p>' + open + '</div>';
  }

  // Member billing self-service (GET/POST /v1/me/billing). Preview/gated: the
  // balance can be "paid" and the card updated, but nothing is ever charged and
  // no live gateway profile is written — the server routes both through the
  // existing gated charge/CIM paths, which stay blocked while charges are off.
  var HISTORY_PILL = {
    paid: ['ok', 'Paid'],
    due: ['wait', 'Upcoming'],
    failed: ['bad', 'Past due'],
    // A refund, a bank return, or a dispute. The label says which payment it was.
    returned: ['ok', 'Returned'],
    posted: ['ok', 'Credit'],
  };
  function historyPill(status) {
    var p = HISTORY_PILL[status] || ['wait', status];
    return '<span class="bill-pill ' + p[0] + '">' + esc(p[1]) + '</span>';
  }
  function balanceCard() {
    var mb = ui.memberBilling;
    if (!mb || !mb.balance) return '';
    var bal = mb.balance;
    var owes = bal.outstandingCents > 0;
    var creditLine = bal.creditCents > 0
      ? '<p class="meta">Account credit available: <strong>' + esc(uiLib.money(bal.creditCents)) + '</strong></p>'
      : '';
    var payBtn = owes
      ? '<button type="button" class="big primary" data-act="pay-balance">Pay ' + esc(uiLib.money(bal.outstandingCents)) + ' (preview)</button>'
      : '';
    var prev = ui.payPreview
      ? '<div class="note">' + esc(ui.payPreview) + '</div>'
      : '';
    return '<div class="card bill-balance' + (owes ? ' attn' : '') + '">' +
      '<div class="meta">Balance due</div>' +
      '<div class="price">' + esc(uiLib.money(bal.outstandingCents)) + '</div>' +
      (owes
        ? '<p>' + (bal.pastDueCount > 0 ? esc(bal.pastDueCount) + ' past-due ' + (bal.pastDueCount === 1 ? 'draft' : 'drafts') + '. ' : '') + 'Preview only — nothing is charged here.</p>'
        : '<p class="quiet">You are all paid up. Nothing is due.</p>') +
      creditLine + payBtn + prev + '</div>';
  }
  function historyList() {
    var mb = ui.memberBilling;
    if (!mb || !mb.items || !mb.items.length) {
      return uiLib.dataMode() === 'live'
        ? '<div class="card"><h3>Billing history</h3><p class="quiet">No billing activity yet.</p></div>'
        : '';
    }
    var rows = mb.items.slice(0, 30).map(function (it) {
      var amt = (it.kind === 'refund' || it.kind === 'credit')
        ? '− ' + esc(uiLib.money(it.amountCents))
        : esc(uiLib.money(it.amountCents));
      return '<div class="card split bill-row"><div><strong>' + esc(it.label) + '</strong>' +
        '<div class="meta">' + esc(rules.prettyDate(it.date)) + '</div></div>' +
        '<div class="bill-amt">' + historyPill(it.status) + '<span>' + amt + '</span></div></div>';
    }).join('');
    return '<h2>Billing history</h2>' + rows;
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
    // Two people pay: this parent sees only their own share and their own cards.
    var split = window.CrmMySplit ? window.CrmMySplit.html(holdCtx(who)) : '';
    var separate = !!split && window.CrmMySplit.separate();
    return '<h1>Payments</h1>' + uiLib.liveNote(ui.liveNote) + liveBill + '<p class="lede">Preview only. Nothing is charged from this screen.</p>' +
      balanceCard() + split +
      (separate ? '' : '<div class="card" data-bonus-month="true"><div class="meta">Next draft</div><div class="price">' + esc(uiLib.money(0)) + '</div><div>' + esc(rules.prettyDate(data.nextDraftOn)) + ' · Referral: free payment</div>' +
      '<p class="meta">Sample tuition is waived for this draft. Pro Shop stays full price. Nothing was charged.</p></div>' +
      '<div class="card"><div class="meta">Following draft</div><div class="price">' + esc(uiLib.money(amount)) + '</div><div>' + esc(who.plan) + '</div>' +
      '<p>Tuition credit ready: <strong>' + esc(uiLib.money(data.creditCents)) + '</strong></p></div>') +
      (separate ? '' : cardOnFileCard()) + form +
      historyList() +
      (separate ? '' : '<h2>Receipts</h2>' + data.receipts.map(function (row) {
        return '<div class="card split"><div><strong>' + esc(row.label) + '</strong><div class="meta">' + esc(rules.prettyDate(row.on)) + '</div></div><div>' + esc(uiLib.money(row.cents)) + '</div></div>';
      }).join(''));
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

  // The seven member categories, in nav order (matches MEMBER_CATEGORIES). Any
  // category the live catalog returns that is not listed is appended after these.
  var CAT_ORDER = ['Uniforms', 'Apparel', 'Weapons', 'Training & Sparring', 'Gear Bags', 'Accessories & Gifts', 'Gift Cards'];
  var MODE_LABEL = { studio_pickup: 'Pickup', ship_to_home: 'Ship', digital: 'Digital' };
  var MODE_ICON = { studio_pickup: 'store', ship_to_home: 'truck', digital: 'spark' };
  var MODE_GROUPS = ['studio_pickup', 'ship_to_home', 'digital'];

  function findItem(sku) {
    return catalog().filter(function (item) { return item.sku === sku; })[0];
  }
  function itemModes(item) {
    var m = (item && item.fulfillmentModes) || [];
    return m.length ? m : ['studio_pickup'];
  }
  function defaultMode(item) {
    var m = itemModes(item);
    if (m.indexOf('studio_pickup') >= 0) return 'studio_pickup';
    if (m.indexOf('ship_to_home') >= 0) return 'ship_to_home';
    return m[0];
  }
  function shopCats() {
    var present = {};
    catalog().forEach(function (i) { present[i.category] = 1; });
    var ordered = CAT_ORDER.filter(function (c) { return present[c]; });
    catalog().forEach(function (i) { if (CAT_ORDER.indexOf(i.category) < 0 && ordered.indexOf(i.category) < 0) ordered.push(i.category); });
    return ['All'].concat(ordered);
  }
  function stockBadge(item) {
    var s = item.stockStatus;
    if (s === 'out') return '<span class="stock out">Out of stock</span>';
    if (s === 'low') return '<span class="stock low">Low stock</span>';
    if (s === 'in') return '<span class="stock in">In stock</span>';
    return '';
  }
  function productImg(item) {
    return item.photoUrl
      ? '<img class="product-photo" alt="" loading="lazy" src="' + esc(item.photoUrl) + '">'
      : art(item.sku);
  }
  function brandMark(item) {
    return item.brand === 'goninja' ? '<span class="brand-chip go">Go Ninja</span>' : '';
  }
  function fulPill(item) {
    return defaultMode(item) === 'digital'
      ? '<span class="ful digital">Emailed</span>'
      : '<span class="ful pickup">Lobby pickup</span>';
  }

  /** Families do not order here yet. An order placed on this page would never reach the front desk. */
  function shopAtDesk() {
    return uiLib.dataMode() === 'live';
  }

  function shopLiveHead() {
    if (uiLib.dataMode() !== 'live') return '';
    if (uiLib.token()) return '';
    return ui.signOpen ? uiLib.signCard('member') : '<button type="button" class="big" data-act="sign-open">Sign in</button>';
  }

  /** Custom uniforms and belts, once the switch is on and there is a student to order for. Null keeps the shop as it was. */
  function customOn() { return ui.custom && ui.custom.children.length && window.CrmShopCustom && window.CrmEventPay ? ui.custom : null; }

  function loadCustom() {
    uiLib.api('/v1/family/shop-custom').then(function (res) {
      var first = !ui.custom;
      ui.custom = res.ok && res.body && res.body.on ? res.body : null;
      if (!ui.custom) return;
      // Once, when the page opens. After that the family went back to the shop from it.
      if (first && window.CrmShopCustom.pending() && !window.CrmShopCustom.isOpen('family')) openCustom('uniform');
      render();
    });
  }

  /** Suggestions by belt, once that switch is on. */
  function loadPicks() {
    uiLib.api('/v1/family/shop-picks').then(function (res) {
      ui.picks = res.ok && res.body && res.body.on ? res.body.children : null;
      if (ui.picks && ui.picks.length) render();
    });
  }
  function picksHtml(where) { return ui.picks && window.CrmShopPicks ? window.CrmShopPicks.family(ui.picks, where) : ''; }

  function openCustom(product, childId, style, size) {
    var on = customOn();
    if (!on) return;
    ui.product = '';
    // A form that is paying stays, so the family sees what happened to that payment.
    if (window.CrmShopCustom.paying('family')) return;
    window.CrmShopCustom.open('family', {
      parts: on.parts, wait: on.wait, noReturns: on.noReturns, children: on.children, product: product, childId: childId, style: style, size: size,
      send: function (path, options) { return uiLib.api(path, options).then(function (res) { return res && !res.offline && res.status ? { status: res.status, body: res.body || {} } : null; }); },
      close: function (changed) { if (changed) loadCustom(); render(); },
    });
  }

  function shop(who) {
    if (customOn() && window.CrmShopCustom.isOpen('family')) return '<div data-shop-custom="family"></div>';
    if (ui.product) {
      var detail = findItem(ui.product);
      if (detail) return productDetail(who, detail);
      ui.product = '';
    }
    var cats = shopCats();
    var items = catalog().filter(function (item) { return ui.category === 'All' || item.category === ui.category; });
    var grid = items.length
      ? '<div class="shop-grid">' + items.map(function (item) {
        return '<button type="button" class="product-tile" data-act="product-open" data-sku="' + esc(item.sku) + '">' +
          '<span class="product-art">' + productImg(item) + fulPill(item) + brandMark(item) + '</span>' +
          '<span class="product-tile-body"><strong>' + esc(item.name) + '</strong>' +
          '<span class="product-tile-foot"><span class="price">' + esc(uiLib.money(item.priceCents)) + '</span>' + stockBadge(item) + '</span>' +
          '<span class="product-add">' + uiLib.icon('bag') + 'View</span></span></button>';
      }).join('') + '</div>'
      : '<p class="quiet">' + (shopAtDesk() && !ui.catalog ? 'The shop list is not loaded. The front desk can show you what is in stock.' : 'Nothing in this category yet.') + '</p>';
    return '<h1>Pro Shop</h1>' + shopLiveHead() + (ui.custom ? window.CrmShopCustom.checkingCard(ui.custom) : '') +
      '<p class="lede">Shop ' + esc(brandName(who)) + ' gear. ' + (shopAtDesk() ? 'Tap an item to see its sizes. ' + (customOn() ? 'Items on the shelf are sold at the front desk.' : 'To buy something, ask at the front desk.') : 'Tap an item for sizes, then pick up at your studio, ship it, or send it digitally. Preview only — nothing is charged.') + '</p>' + picksHtml('shop') + (ui.custom ? window.CrmShopCustom.shopCard(ui.custom) : '') +
      '<div class="chips shop-cats">' + cats.map(function (cat) {
        return '<button type="button" class="chip' + (ui.category === cat ? ' on' : '') + '" data-act="shop-cat" data-cat="' + esc(cat) + '">' + esc(cat) + '</button>';
      }).join('') + '</div>' +
      grid + cartBlock(who) + orderList(who);
  }

  function productDetail(who, item) {
    var size = ui.sizes[item.sku] || '';
    var hasVariants = (item.variants || []).length > 0;
    var needSize = hasVariants && !size;
    var out = item.stockStatus === 'out';
    var modes = itemModes(item);
    var modeLine = modes.map(function (m) {
      return '<span class="mode-tag">' + uiLib.icon(MODE_ICON[m] || 'spark') + (MODE_LABEL[m] || m) + (m === 'ship_to_home' ? ' · ' + uiLib.money(data.shippingCents) : m === 'studio_pickup' ? ' · Free' : '') + '</span>';
    }).join('');
    // A variant is a size string OR a { label, color } object (color-accurate swatch).
    var anyColor = (item.variants || []).some(function (v) { return v && typeof v === 'object' && v.color; });
    var sizeChips = hasVariants
      ? '<h3 class="field-head">' + (anyColor ? 'Options' : 'Size') + '</h3><div class="chips">' + item.variants.map(function (variant) {
        var label = (variant && typeof variant === 'object') ? variant.label : variant;
        var color = (variant && typeof variant === 'object') ? variant.color : '';
        var dot = color ? '<span class="swatch-dot" style="background:' + esc(color) + '"></span>' : '';
        return '<button type="button" class="chip' + (size === label ? ' on' : '') + '" data-act="size" data-sku="' + esc(item.sku) + '" data-size="' + esc(label) + '">' + dot + esc(label) + '</button>';
      }).join('') + '</div>'
      : '';
    var btn = shopAtDesk() ? '<p class="note" role="note"><strong>Ask at the front desk</strong> to buy this or to order your size.</p>' : out
      ? '<button type="button" class="big" disabled>Out of stock</button>'
      : '<button type="button" class="big primary" data-act="add-item" data-sku="' + esc(item.sku) + '"' + (needSize ? ' disabled' : '') + '>' + (needSize ? 'Tap a size' : 'Add to bag') + '</button>';
    return '<button type="button" class="textbtn shop-back" data-act="product-back">‹ Back to the shop</button>' +
      '<article class="product-detail ' + (item.brand === 'goninja' ? 'brand-go' : 'brand-lvlup') + '">' +
      '<div class="product-detail-art">' + productImg(item) + fulPill(item) + brandMark(item) + '</div>' +
      '<div class="product-detail-body"><h1>' + esc(item.name) + '</h1>' +
      '<div class="product-detail-meta"><span class="price">' + esc(uiLib.money(item.priceCents)) + '</span>' + stockBadge(item) + '</div>' +
      '<p>' + esc(item.description) + '</p>' +
      sizeChips +
      (shopAtDesk() ? '' : '<div class="mode-tags">' + modeLine + '</div>') +
      btn + customLink(item) + '</div></article>' + cartBlock(who) + orderList(who);
  }

  /** On a uniform or a belt: the same thing made for the student. */
  function customLink(item) {
    if (!customOn()) return '';
    var words = item.category + ' ' + item.name;
    var kind = /belt/i.test(words) ? 'belt' : /uniform|dobok/i.test(words) ? 'uniform' : '';
    return kind ? '<button type="button" class="big" data-act="custom-open" data-id="' + kind + '">Order a custom ' + kind + ' and see the price</button>' : '';
  }

  function cartLineCents(line) {
    var item = findItem(line.sku);
    return item ? item.priceCents * line.qty : 0;
  }
  function cartGroups() {
    var groups = {};
    ui.cart.forEach(function (line, i) {
      var item = findItem(line.sku);
      var mode = line.mode || (item ? defaultMode(item) : 'studio_pickup');
      (groups[mode] = groups[mode] || []).push({ line: line, index: i, item: item });
    });
    return groups;
  }

  function cartLineRow(entry) {
    var line = entry.line, item = entry.item, i = entry.index;
    var name = (item ? item.name : line.sku) + (line.variant ? ' · ' + line.variant : '');
    var modes = item ? itemModes(item) : ['studio_pickup'];
    var moveChips = modes.length > 1
      ? '<div class="line-modes">' + modes.map(function (m) {
        var on = (line.mode || defaultMode(item)) === m ? ' on' : '';
        return '<button type="button" class="chip tiny' + on + '" data-act="line-mode" data-i="' + i + '" data-mode="' + m + '">' + (MODE_LABEL[m] || m) + '</button>';
      }).join('') + '</div>'
      : '';
    return '<div class="cart-line"><div class="cart-line-main"><strong>' + esc(name) + '</strong>' +
      '<div class="qty"><button type="button" class="qtybtn" data-act="line-dec" data-i="' + i + '" aria-label="Fewer">−</button>' +
      '<span>' + esc(line.qty) + '</span>' +
      '<button type="button" class="qtybtn" data-act="line-inc" data-i="' + i + '" aria-label="More">+</button>' +
      '<button type="button" class="textbtn line-remove" data-act="line-remove" data-i="' + i + '">Remove</button></div>' + moveChips + '</div>' +
      '<span class="cart-line-price">' + esc(uiLib.money(cartLineCents(line))) + '</span></div>';
  }

  function groupOptions(mode) {
    if (mode === 'ship_to_home') {
      return '<div class="stack ship-fields"><label>Street<input id="ship-line" value="' + esc(ui.address.line1) + '"></label>' +
        '<label>City<input id="ship-city" value="' + esc(ui.address.city) + '"></label>' +
        '<div class="row"><label>State<input id="ship-region" value="' + esc(ui.address.region) + '"></label><label>ZIP<input id="ship-postal" value="' + esc(ui.address.postal) + '"></label></div>' +
        '<p class="meta">Sample home for this preview. Edit it if you want. Shipping ' + esc(uiLib.money(data.shippingCents)) + '.</p></div>';
    }
    if (mode === 'digital') {
      return '<p class="meta">Emailed to the address on your account. Nothing ships.</p>';
    }
    var schools = data.schools.map(function (row) {
      return '<button type="button" class="chip' + (ui.pickupSchool === row.id ? ' on' : '') + '" data-act="cart-school" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('');
    return '<div class="chips">' + schools + '</div><p class="meta">Ready at ' + esc(uiLib.school(ui.pickupSchool).name) + ' · ' + esc(uiLib.school(ui.pickupSchool).city) + '</p>';
  }

  function cartBlock(who) {
    if (shopAtDesk()) return '';
    if (!ui.cart.length) return '<h2>Bag</h2><p class="quiet">Your bag is empty.</p>';
    var groups = cartGroups();
    var grand = 0;
    var blocks = MODE_GROUPS.filter(function (m) { return groups[m]; }).map(function (mode) {
      var entries = groups[mode];
      var sub = entries.reduce(function (sum, e) { return sum + cartLineCents(e.line); }, 0);
      var shipping = mode === 'ship_to_home' ? data.shippingCents : 0;
      grand += sub + shipping;
      var head = '<div class="cart-group-head">' + uiLib.icon(MODE_ICON[mode] || 'spark') + '<strong>' + (MODE_LABEL[mode] || mode) +
        '</strong><span class="meta">' + (mode === 'studio_pickup' ? 'Pick up at your studio' : mode === 'ship_to_home' ? 'Ship to your home' : 'Delivered by email') + '</span></div>';
      var shipLine = shipping ? '<div class="split"><span>Shipping</span><span>' + esc(uiLib.money(shipping)) + '</span></div>' : '';
      return '<div class="card cart-group">' + head + entries.map(cartLineRow).join('') + groupOptions(mode) + shipLine +
        '<div class="split"><span>Subtotal</span><strong>' + esc(uiLib.money(sub + shipping)) + '</strong></div></div>';
    }).join('');
    return '<h2>Your bag</h2>' + blocks +
      '<div class="card cart-total"><div class="split"><span>Total</span><strong>' + esc(uiLib.money(grand)) + '</strong></div>' +
      '<p class="meta">Preview checkout. No card is charged.</p>' +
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

  /** What a family reads on a class. `booked` is what a reservation says when nobody was checked in. */
  function classStatus(row, booked) {
    if (row.kind !== 'class') return row.status;
    if (row.checkedIn || row.status === 'checked_in') return 'Checked in';
    if (row.notCheckedIn) return 'Not checked in. Ask the front desk.';
    if (row.status === 'no_show') return 'Did not come';
    return row.status === 'booked' ? booked : row.status;
  }

  function classes(who) {
    if (who.role === 'parent') {
      return '<h1>Classes</h1><p class="lede">Tap a student at the top. Classes match their program.</p>';
    }
    var monday = rules.mondayOf(ui.day);
    var days = [0, 1, 2, 3, 4, 5].map(function (offset) { return rules.addDays(monday, offset); });
    var rows = weekClasses().filter(function (cls) { return rules.classFits(who, cls) && cls.date === ui.day; });
    var reservations = '';
    if (uiLib.dataMode() === 'live' && ui.liveReservations) {
      var up = ((ui.liveReservations.upcoming && ui.liveReservations.upcoming.bookings) || []).concat((ui.liveReservations.upcoming && ui.liveReservations.upcoming.events) || []);
      var pastRows = ((ui.liveReservations.past && ui.liveReservations.past.bookings) || []).concat((ui.liveReservations.past && ui.liveReservations.past.events) || []);
      reservations = '<h2>My reservations</h2>' +
        (up.length ? up.map(function (row) {
          return '<div class="card"><strong>' + esc(row.title) + '</strong><div class="meta">' + esc(row.memberName || '') + ' · ' + esc(classStatus(row, row.status)) + (row.source === 'gymdesk_import' ? ' · GymDesk import' : '') + '</div></div>';
        }).join('') : '<p class="quiet">No upcoming reservations.</p>') +
        '<h2>Past</h2>' +
        (pastRows.length ? pastRows.slice(0, 8).map(function (row) {
          return '<div class="card"><strong>' + esc(row.title) + '</strong><div class="meta">' + esc(row.memberName || '') + ' · ' + esc(row.classCanceled ? 'Class canceled by the school' + (row.cancelReason ? ': ' + row.cancelReason : '') : classStatus(row, 'Attended')) + '</div></div>';
        }).join('') : '<p class="quiet">No past reservations.</p>');
    }
    return '<h1>Classes</h1><p class="lede">' + esc(who.first) + ' · ' + esc(who.program) + ' · ' + esc(who.belt) + ' belt. Only classes this membership can book.</p>' + reservations +
      '<div class="chips">' + days.map(function (iso) {
        return '<button type="button" class="chip' + (ui.day === iso ? ' on' : '') + '" data-act="day" data-date="' + iso + '">' + esc(rules.prettyDate(iso)) + '</button>';
      }).join('') + '</div>' +
      canceledHere(who) +
      (rows.length ? rows.map(classCard).join('') : '<div class="card"><p>Nothing for this day. Try another day.</p></div>');
  }

  function canceledHere(who) {
    if (uiLib.dataMode() !== 'live') return '';
    return (ui.liveCanceled || []).filter(function (row) { return row.date === ui.day && row.locationId === who.school; }).map(function (row) {
      return '<div class="card"><h3>' + esc(row.title) + '</h3><div>' + esc(rules.prettyTime(row.time)) + '</div><div class="note">Canceled' + (row.reason ? ': ' + esc(row.reason) : '') + '</div></div>';
    }).join('');
  }

  function bookingFor(classId) {
    return store.bookings.filter(function (row) {
      return row.classId === classId && row.personId === store.personId && row.status !== 'cancelled';
    })[0];
  }

  // Every student in the family (the parent is never a bookable person).
  function familyStudents() {
    return (data.family || []).filter(function (row) { return row.role !== 'parent'; });
  }

  // The family members this class fits (program + age + school), for the
  // "Who's coming?" multi-select. Reuses the same classFits the single flow uses.
  function studentsForClass(cls) {
    return familyStudents().filter(function (member) { return rules.classFits(member, cls); });
  }

  function bookingForMember(classId, memberId) {
    return store.bookings.filter(function (row) {
      return row.classId === classId && row.personId === memberId && row.status !== 'cancelled';
    })[0];
  }

  // Per-member scheduler check (mirror of classOffer, but for a named member).
  function classOfferFor(who, cls, waitlist) {
    if (!window.CrmScheduler) return { ok: true, code: 'ok', message: '', limit: null, priceCents: 0 };
    return window.CrmScheduler.evaluateBooking({
      person: who, session: cls, bookings: store.bookings, sessions: weekClasses(),
      now: store.today + 'T12:00:00', waitlist: waitlist === true,
    });
  }

  // The checked set for a class's multi-select. Lazily defaults to the currently
  // selected person when they fit, otherwise the first eligible member.
  function classPickSet(cls, eligible) {
    if (!ui.classPick[cls.id]) {
      var seed = {};
      var current = eligible.filter(function (m) { return m.id === store.personId; })[0];
      var first = current || eligible[0];
      if (first && !bookingForMember(cls.id, first.id)) seed[first.id] = true;
      ui.classPick[cls.id] = seed;
    }
    return ui.classPick[cls.id];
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
    var left = rules.seatsLeft(cls, store.bookings);
    var where = uiLib.school(cls.locationId).name;
    var credit = window.CrmScheduler ? '<div class="meta">' + esc(window.CrmScheduler.creditLabel(cls.creditWeight)) + '</div>' : '';
    var head = '<h3>' + esc(cls.title) + '</h3><div>' + esc(rules.prettyTime(cls.time)) + ' · ' + esc(where) + '</div><div class="meta">' + (left > 0 ? left + ' spots left' : 'Full') + '</div>' + credit;
    var students = familyStudents();
    // A family with more than one student gets the "Who's coming?" multi-select;
    // students whose program/age/school does not fit are shown but not bookable.
    if (students.length > 1) {
      return '<div class="card">' + head + whoIsComing(cls, students, left) + '</div>';
    }
    // A single-student family: the original single-person flow.
    var mine = bookingFor(cls.id);
    var offer = classOffer(cls, false);
    var limit = offer.limit && offer.limit.max ? '<div class="meta">' + offer.limit.used + ' of ' + offer.limit.max + ' this ' + offer.limit.period + '</div>' : '';
    var blocked = !mine && offer && !offer.ok && offer.code !== 'full';
    var state = mine
      ? '<div class="note">' + (mine.status === 'waitlist' ? 'You are on the waitlist.' : mine.status === 'late_cancel' ? 'Late cancel. This still counts on the plan.' : 'You are booked.') + '</div><button type="button" class="big" data-act="cancel-book" data-id="' + esc(cls.id) + '">Cancel</button>'
      : blocked
        ? '<div class="note">' + esc(offer.message) + '</div>'
        : (left > 0
          ? '<button type="button" class="big primary" data-act="book" data-id="' + esc(cls.id) + '">Book</button>'
          : '<button type="button" class="big" data-act="wait" data-id="' + esc(cls.id) + '">Join Waitlist</button>');
    return '<div class="card">' + head + limit + state + '</div>';
  }

  // The "Who's coming?" multi-select for a class: a checkbox per eligible family
  // member (defaulting to the current person), each showing their state, with one
  // "Book (N)" action that books every checked member at once. Classes are included
  // with the membership, so each row shows "Included" — nothing is charged.
  function whoIsComing(cls, students, left) {
    var eligible = students.filter(function (member) { return rules.classFits(member, cls); });
    var picks = classPickSet(cls, eligible);
    var available = 0;
    var rows = students.map(function (member) {
      if (!rules.classFits(member, cls)) {
        return '<div class="who-row is-off"><span class="who-name">' + esc(member.first) + '</span><span class="who-state">Not in this class</span></div>';
      }
      var mine = bookingForMember(cls.id, member.id);
      if (mine) {
        var word = mine.status === 'waitlist' ? 'Waitlist' : mine.status === 'late_cancel' ? 'Late cancel' : 'Booked';
        return '<div class="who-row is-on"><span class="who-name">' + esc(member.first) + '</span>' +
          '<span class="who-state">' + esc(word) + '</span>' +
          '<button type="button" class="textbtn" data-act="cancel-book-for" data-id="' + esc(cls.id) + '" data-member="' + esc(member.id) + '">Cancel</button></div>';
      }
      var offer = classOfferFor(member, cls, false);
      if (offer && !offer.ok && offer.code !== 'full') {
        return '<div class="who-row is-off"><span class="who-name">' + esc(member.first) + '</span><span class="who-state">' + esc(offer.message) + '</span></div>';
      }
      available += 1;
      var checked = picks[member.id] ? ' checked' : '';
      return '<label class="who-row"><input type="checkbox" data-act="fam-pick-class" data-id="' + esc(cls.id) + '" data-member="' + esc(member.id) + '"' + checked + '>' +
        '<span class="who-name">' + esc(member.first) + '</span><span class="who-price">Included</span></label>';
    }).join('');
    var count = eligible.filter(function (m) { return picks[m.id] && !bookingForMember(cls.id, m.id); }).length;
    var label = left > 0 ? 'Book' : 'Join waitlist';
    var action = available
      ? '<button type="button" class="big primary" data-act="fam-book-class" data-id="' + esc(cls.id) + '"' + (count ? '' : ' disabled') + '>' + esc(label) + (count ? ' (' + count + ')' : '') + '</button>'
      : '<p class="quiet">Everyone eligible is already on this class.</p>';
    return '<div class="who-box"><p class="who-head">Who’s coming?</p>' + rows + action + '</div>';
  }

  function placeLabel(id) {
    var place = uiLib.school(id);
    var name = place.name || id;
    if (place.brand && name.indexOf(place.brand) !== 0) return place.brand + ' ' + name;
    return name;
  }

  function eventAllSchools(event) {
    return event && (event.allSchools === true || event.all_schools === true || !event.locationId);
  }

  function memberCanSeeEvent(who, event) {
    if (!who || !event) return false;
    var school = uiLib.school(who.school);
    var brand = school.brand === 'Go Ninja' ? 'goninja' : 'lvlup';
    if (event.locationId && event.locationId === who.school) return true;
    var eventBrand = event.brand === 'goninja' || (event.locationId && String(event.locationId).indexOf('goninja') === 0) ? 'goninja' : 'lvlup';
    if (eventAllSchools(event) && eventBrand === brand) return true;
    if (brand === 'lvlup' && event.showInLvlupMemberPortal === true) return true;
    return false;
  }

  function portalEvents(who) {
    var school = uiLib.school(who.school);
    var brand = school.brand === 'Go Ninja' ? 'goninja' : 'lvlup';
    var rows;
    if (uiLib.dataMode() === 'live' && ui.liveEvents) {
      rows = ui.liveEvents;
    } else {
      rows = rules.memberPortalEvents(store.today, brand, store.extraEvents || []);
    }
    return rows.filter(function (row) { return memberCanSeeEvent(who, row); });
  }

  function eventWhen(event) {
    return rules.prettyDate(event.date) + (event.endDate && event.endDate !== event.date ? ' – ' + rules.prettyDate(event.endDate) : '') + ' · ' + rules.prettyTime(event.time);
  }

  // The family members this event is offered to (its brand shows on their portal).
  function studentsForEvent(event) {
    return familyStudents().filter(function (member) {
      return portalEvents(member).some(function (e) { return e.id === event.id; });
    });
  }

  function eventSignedFor(eventId, memberId) {
    return store.eventSignups.some(function (row) { return row.eventId === eventId && row.personId === memberId; });
  }

  function eventPickSet(event, eligible) {
    if (!ui.eventPick[event.id]) {
      var seed = {};
      var current = eligible.filter(function (m) { return m.id === store.personId; })[0];
      var first = current || eligible[0];
      if (first && !eventSignedFor(event.id, first.id)) seed[first.id] = true;
      ui.eventPick[event.id] = seed;
    }
    return ui.eventPick[event.id];
  }

  function eventPriceLabel(event) {
    if (event.signupNote) return event.signupNote;
    var cents = Number(event.memberPriceCents) || 0;
    return cents > 0 ? rules.priceLabel(cents) + ' (member)' : 'Included';
  }

  function eventSignup(who, event) {
    var eligible = studentsForEvent(event);
    if (event.signupNote && !eligible.some(function (kid) { return eventSignedFor(event.id, kid.id); })) return '<div class="note">' + esc(event.signupNote) + '</div>';
    // More than one of my kids can go → register several at once.
    if (eligible.length > 1) return whoIsComingEvent(who, event, eligible);
    var on = store.eventSignups.some(function (row) { return row.eventId === event.id && row.personId === store.personId; });
    var prompt = eventWaiverPrompt(who, event);
    if (on) {
      return prompt + '<div class="note">' + esc(who.first) + ' is signed up.</div><button type="button" class="big" data-act="event-off" data-id="' + esc(event.id) + '">Remove</button>';
    }
    return prompt + '<button type="button" class="big primary" data-act="event-go" data-id="' + esc(event.id) + '">Register</button>';
  }

  // "Who's coming?" for an event: a checkbox per eligible family member (member
  // pricing per child), their own waiver prompt when one is required, and a single
  // "Register (N)" action. Preview only — nothing is charged.
  function whoIsComingEvent(who, event, eligible) {
    var picks = eventPickSet(event, eligible);
    var price = eventPriceLabel(event);
    var available = 0;
    var rows = eligible.map(function (member) {
      if (eventSignedFor(event.id, member.id)) {
        return '<div class="who-row is-on"><span class="who-name">' + esc(member.first) + '</span>' +
          '<span class="who-state">Signed up</span>' +
          '<button type="button" class="textbtn" data-act="event-off-for" data-id="' + esc(event.id) + '" data-member="' + esc(member.id) + '">Remove</button></div>';
      }
      available += 1;
      var checked = picks[member.id] ? ' checked' : '';
      return '<label class="who-row"><input type="checkbox" data-act="fam-pick-event" data-id="' + esc(event.id) + '" data-member="' + esc(member.id) + '"' + checked + '>' +
        '<span class="who-name">' + esc(member.first) + '</span><span class="who-price">' + esc(price) + '</span></label>';
    }).join('');
    // Each eligible member's own waiver prompt (empty when none is required).
    var waivers = eligible.map(function (member) { return eventWaiverPrompt(member, event); }).join('');
    var count = eligible.filter(function (m) { return picks[m.id] && !eventSignedFor(event.id, m.id); }).length;
    var action = available
      ? '<button type="button" class="big primary" data-act="fam-register-event" data-id="' + esc(event.id) + '"' + (count ? '' : ' disabled') + '>Register' + (count ? ' (' + count + ')' : '') + '</button>'
      : '<p class="quiet">Everyone is already signed up.</p>';
    return '<div class="who-box"><p class="who-head">Who’s coming?</p>' + rows + waivers + action + '</div>';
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
    var rows = portalEvents(who).slice().sort(function (a, b) {
      return String(a.date || '').localeCompare(String(b.date || ''))
        || String(a.time || '').localeCompare(String(b.time || ''))
        || String(a.title || '').localeCompare(String(b.title || ''));
    });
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
      if (partyLiveActive()) return partyLiveStep2(who, school, bars);
      var packs = data.packages.filter(function (row) { return row.brand === school.partyBrand; });
      var dates = rules.partyDates(store.today);
      return '<h1>Date and package</h1><p class="lede">Step 2 of 3 · ' + esc(school.name) + '</p>' + bars +
        partyLiveNote(school) +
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
    if (partyLiveActive()) return partyLiveStep3(who, school, bars);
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

  // --- Live Go Ninja booking (real catalog + POST /book, gated /complete) ----
  // The real party-booking backend serves Go Ninja only. In live mode, when a Go
  // Ninja school is chosen, the wizard books against the authoritative slot/package
  // catalog instead of the sample slot model. LVLUP schools and demo mode keep the
  // sample flow. Nothing here charges: /book records a charge-free pending booking,
  // and /complete is gated by PARTY_BOOKING_ENABLED (returns a preview).

  function partyLiveActive() {
    var school = uiLib.school(ui.party.locationId);
    return uiLib.dataMode() === 'live' &&
      school && school.partyBrand === 'goninja' &&
      !!ui.partyCatalogLive && ui.partyCatalogLive.locationId === ui.party.locationId;
  }

  function partyLiveNote(school) {
    if (uiLib.dataMode() !== 'live' || !school || school.partyBrand !== 'goninja') return '';
    if (ui.partyCatalogLive && ui.partyCatalogLive.locationId === ui.party.locationId) return '';
    return '<p class="meta">Loading the live party catalog…</p>';
  }

  function partyCatalogPackage(packageId) {
    var cat = ui.partyCatalogLive;
    if (!cat) return null;
    return (cat.packages || []).filter(function (p) { return p.packageId === packageId; })[0] || null;
  }

  // Package + per-guest add-on math, mirrors priceParty() in crm/src/parties.ts.
  function partyLiveQuote() {
    var cat = ui.partyCatalogLive;
    var pack = partyCatalogPackage(ui.party.packageId);
    if (!cat || !pack) return null;
    var guests = Math.max(1, Number(ui.party.guestCount) || 1);
    var lines = [];
    var total = Number(pack.priceCents) || 0;
    (cat.addons || []).forEach(function (addon) {
      if (ui.party.addons.indexOf(addon.addonId) < 0) return;
      var qty = addon.perGuest ? guests : 1;
      var lineCents = (Number(addon.priceCents) || 0) * qty;
      total += lineCents;
      lines.push({ name: addon.name, perGuest: addon.perGuest, qty: qty, lineCents: lineCents });
    });
    return { pack: pack, guests: guests, addons: lines, totalCents: total };
  }

  function partyLiveStep2(who, school, bars) {
    var cat = ui.partyCatalogLive;
    var slots = (cat.slots || []);
    var slotHtml = slots.length
      ? '<div class="stack">' + slots.map(function (slot) {
          var on = ui.party.slotId === slot.slotId;
          return '<button type="button" class="choice' + (on ? ' on' : '') + '" data-act="party-slot" data-id="' + esc(slot.slotId) + '"><strong>' + esc(slot.when) + '</strong></button>';
        }).join('') + '</div>'
      : '<p class="meta">No open party times at this school right now. Check back soon.</p>';
    var packs = (cat.packages || []);
    var packHtml = '<div class="stack">' + packs.map(function (pack) {
      var cap = pack.guestCapacity != null ? ' · up to ' + pack.guestCapacity + ' kids' : '';
      return '<button type="button" class="choice' + (ui.party.packageId === pack.packageId ? ' on' : '') + '" data-act="party-pack-live" data-id="' + esc(pack.packageId) + '"><strong>' + esc(pack.name) + '</strong><span class="meta">' + esc(pack.priceLabel + ' · ' + pack.durationMin + ' min' + cap) + '</span></button>';
    }).join('') + '</div>';
    var pack = partyCatalogPackage(ui.party.packageId);
    var capNote = pack && pack.guestCapacity != null ? ' (max ' + pack.guestCapacity + ')' : '';
    var guestHtml = '<h2>How many kids' + esc(capNote) + '</h2>' +
      '<input id="party-guest" type="number" inputmode="numeric" min="1" step="1" value="' + esc(String(ui.party.guestCount || '')) + '" placeholder="e.g. 10">';
    var addons = (cat.addons || []);
    var addonHtml = addons.length
      ? '<h2>Add-ons</h2><div class="stack">' + addons.map(function (addon) {
          var on = ui.party.addons.indexOf(addon.addonId) >= 0;
          return '<label class="checkline"><input type="checkbox"' + (on ? ' checked' : '') + ' data-act="party-addon" data-id="' + esc(addon.addonId) + '"> ' + esc(addon.name + ' · ' + addon.priceLabel) + '</label>';
        }).join('') + '</div>'
      : '';
    var ready = ui.party.slotId && ui.party.packageId && Number(ui.party.guestCount) >= 1;
    return '<h1>Time and package</h1><p class="lede">Step 2 of 3 · ' + esc(cat.schoolName || school.name) + '</p>' + bars +
      uiLib.liveNote(ui.liveNote) +
      '<h2>Party time</h2>' + slotHtml +
      '<h2>Package</h2>' + packHtml +
      guestHtml +
      addonHtml +
      '<button type="button" class="big primary" data-act="party-next"' + (ready ? '' : ' disabled') + '>Continue</button>' +
      '<button type="button" class="textbtn" data-act="party-back">Back</button>';
  }

  function partyLiveStep3(who, school, bars) {
    var cat = ui.partyCatalogLive;
    var slot = (cat.slots || []).filter(function (s) { return s.slotId === ui.party.slotId; })[0];
    var quote = partyLiveQuote();
    if (!slot || !quote) {
      // The chosen slot aged out of the catalog (or the package is gone). Send the
      // host back to step 2 to re-pick against the current list.
      return '<h1>Confirm</h1>' + bars + '<p class="meta">That party time is no longer open. Pick another.</p>' +
        '<button type="button" class="big primary" data-act="party-back">Back to times</button>';
    }
    var addonLines = quote.addons.map(function (l) {
      return '<div class="party-quote-line"><span>' + esc(l.name) + (l.perGuest ? ' (×' + l.qty + ' kids)' : '') + '</span><span>' + esc(uiLib.money(l.lineCents)) + '</span></div>';
    }).join('');
    return '<h1>Confirm</h1><p class="lede">Step 3 of 3 · Check this, then tap Book party.</p>' + bars +
      uiLib.liveNote(ui.liveNote) +
      '<div class="card"><h3>' + esc(quote.pack.name) + '</h3>' +
      '<p>' + esc((cat.schoolName || school.name)) + '</p>' +
      '<p>' + esc(slot.when) + ' · ' + esc(quote.guests + ' kids') + '</p>' +
      '<div class="party-quote-line"><span>' + esc(quote.pack.name) + '</span><span>' + esc(quote.pack.priceLabel) + '</span></div>' +
      addonLines +
      '<div class="price">' + esc(uiLib.money(quote.totalCents)) + '</div>' +
      '<p class="meta">Preview only. This holds the room and never charges a card. Payment is arranged with the school.</p></div>' +
      '<label class="checkline"><input type="checkbox"' + (ui.party.waiverOk ? ' checked' : '') + ' data-act="party-live-waiver"> I agree to the party host waiver on behalf of my family.</label>' +
      '<button type="button" class="big primary" data-act="party-confirm-live"' + (ui.party.waiverOk && !ui.partyBusy ? '' : ' disabled') + '>' + (ui.partyBusy ? 'Booking…' : 'Book party') + '</button>' +
      '<button type="button" class="textbtn" data-act="party-back">Back</button>' +
      partyList();
  }

  function loadPartyCatalog(locationId) {
    if (uiLib.dataMode() !== 'live') return;
    var school = uiLib.school(locationId);
    if (!school || school.partyBrand !== 'goninja') { ui.partyCatalogLive = null; return; }
    uiLib.api('/v1/public/party-booking/options?locationId=' + encodeURIComponent(locationId)).then(function (res) {
      if (res.offline) { ui.liveNote = 'The sandbox API is offline. Showing the sample party flow. Nothing was charged.'; ui.partyCatalogLive = null; render(); return; }
      if (res.ok && res.body && res.body.catalog) {
        ui.partyCatalogLive = res.body.catalog;
        ui.liveNote = 'Live party catalog. Nothing is charged.';
        // Seed a sensible default guest count within the first package's capacity.
        if (!ui.party.guestCount) {
          var firstPack = (res.body.catalog.packages || [])[0];
          var cap = firstPack && firstPack.guestCapacity != null ? firstPack.guestCapacity : 12;
          ui.party.guestCount = Math.min(10, cap);
        }
        render();
        return;
      }
      ui.partyCatalogLive = null;
      render();
    });
  }

  // Clamp the typed guest count to [1, package capacity]; 0 means "empty".
  function setPartyGuestCount(raw) {
    var g = Math.round(Number(raw));
    var gp = partyCatalogPackage(ui.party.packageId);
    if (!Number.isFinite(g) || g < 1) g = 0;
    if (gp && gp.guestCapacity != null && g > gp.guestCapacity) g = gp.guestCapacity;
    ui.party.guestCount = g;
  }

  // Update just the Continue button's enabled state without a full render, so the
  // guest-count field keeps focus while the host is still typing.
  function updatePartyGuestDependents() {
    var btn = document.querySelector('[data-act="party-next"]');
    if (!btn) return;
    var ready = ui.party.slotId && ui.party.packageId && Number(ui.party.guestCount) >= 1;
    btn.disabled = !ready;
  }

  // Idempotency key for the live booking so a double-tap or a retry does not book
  // the same party twice (the backend dedupes on client_key).
  function partyClientKey() {
    if (!ui.party.clientKey) {
      ui.party.clientKey = 'mw_' + (store.personId || 'anon') + '_' + Date.now() + '_' + Math.random().toString(16).slice(2, 8);
    }
    return ui.party.clientKey;
  }

  // A plausible sandbox host contact. No real PII — the member sample carries no
  // email, so this derives an example.test address from the signed-in name.
  function partyHostContact(who) {
    var host = who.role === 'parent' ? who : (data.family.filter(function (r) { return r.role === 'parent'; })[0] || who);
    var name = (host.first + ' ' + host.last).trim();
    var email = (host.first + '.' + host.last).toLowerCase().replace(/[^a-z.]/g, '') + '@example.test';
    return { name: name, email: email };
  }

  // A short human label for a referral invite's lifecycle.
  function referStatusLabel(row) {
    var reward = row.referrerRewardState;
    if (reward === 'released') return 'Bonus earned';
    if (reward === 'pending' && row.status === 'enrolled') return 'Friend enrolled · bonus pending';
    if (row.status === 'enrolled') return 'Friend enrolled';
    if (row.status === 'sent') return 'Invited';
    return row.status || 'Invited';
  }

  function sendReferralInvite(who) {
    if (ui.referBusy) return;
    var box = document.getElementById('refer-email');
    var email = ((box && box.value) || '').trim();
    if (!email || email.indexOf('@') < 1) { toast('bad', 'Enter a friend’s email like friend@example.test.'); return; }
    ui.referBusy = true;
    render();
    // Preview member ids are not UUIDs; only send a real UUID so the uuid column
    // never sees a sample id. The backend derives the family from the actor.
    var isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(who.id || ''));
    uiLib.api('/v1/referrals/invite', {
      method: 'POST',
      body: {
        contacts: [{ channel: 'email', contact: email }],
        locationId: who.school || 'waunakee',
        referrerMemberId: (who.role !== 'parent' && isUuid) ? who.id : null,
      },
    }).then(function (res) {
      ui.referBusy = false;
      if (res.offline) { toast('bad', 'The sandbox API is offline. Nothing was sent.'); render(); return; }
      if (!res.ok) {
        var msg = res.body && res.body.error && res.body.error.message ? res.body.error.message : 'That invite could not be saved.';
        toast('bad', msg);
        render();
        return;
      }
      toast('ok', res.body && res.body.referralEnabled ? 'Invite sent.' : 'Invite recorded. Nothing was sent while referrals are gated off.');
      // Refresh the live list so the new invite shows.
      uiLib.api('/v1/referrals/invites').then(function (list) {
        if (list.ok && list.body && list.body.invites) ui.referLive = list.body;
        render();
      });
    });
  }

  function confirmPartyLive(who) {
    if (ui.partyBusy) return;
    var cat = ui.partyCatalogLive;
    var quote = partyLiveQuote();
    if (!cat || !quote) { toast('bad', 'Pick a time and package first.'); ui.partyStep = 2; render(); return; }
    if (!ui.party.waiverOk) { toast('bad', 'Please agree to the host waiver.'); return; }
    var host = partyHostContact(who);
    var child = who.role === 'parent'
      ? (data.family.filter(function (r) { return r.role !== 'parent'; })[0] || who)
      : who;
    ui.partyBusy = true;
    render();
    uiLib.api('/v1/public/party-booking/book', {
      method: 'POST',
      body: {
        locationId: ui.party.locationId,
        slotId: ui.party.slotId,
        packageId: ui.party.packageId,
        guestCount: Number(ui.party.guestCount),
        childName: child.first + ' ' + child.last,
        childAge: String(child.age || ''),
        contact: { name: host.name, email: host.email },
        addons: ui.party.addons.slice(),
        waiver: { signerName: host.name, accepted: true },
        clientKey: partyClientKey(),
      },
    }).then(function (res) {
      if (res.offline) { ui.partyBusy = false; toast('bad', 'The sandbox API is offline. Nothing was booked or charged.'); render(); return; }
      if (!res.ok || !res.body || !res.body.booking) {
        ui.partyBusy = false;
        var msg = res.body && res.body.error && res.body.error.message ? res.body.error.message : 'That party time could not be booked. Pick another.';
        toast('bad', msg);
        // A stale slot (someone booked it, or it aged out): refresh and step back.
        ui.party.slotId = '';
        loadPartyCatalog(ui.party.locationId);
        ui.partyStep = 2;
        render();
        return;
      }
      var booking = res.body.booking;
      ui.partyBooking = booking;
      // Mirror it into the local list so "Booked" shows it. Live Go Ninja bookings
      // use the backend booking key (no sample RSVP host page).
      store.parties.push({
        id: booking.bookingKey,
        bookingKey: booking.bookingKey,
        locationId: booking.locationId,
        date: booking.date,
        time: booking.time,
        packageId: booking.quote ? booking.quote.packageId : ui.party.packageId,
        personId: who.id,
        status: 'booked',
        live: true,
        slug: '',
        publicUrl: '',
      });
      save();
      // Ask the gated completion seam. While PARTY_BOOKING_ENABLED is off it returns
      // {disabled:true} and writes nothing more — the booking stays a charge-free
      // hold. We surface that honestly rather than claiming a confirmed checkout.
      uiLib.api('/v1/public/party-booking/book/' + encodeURIComponent(booking.bookingKey) + '/complete', { method: 'POST', body: {} })
        .then(function (cres) {
          ui.partyBusy = false;
          var completed = cres.ok && cres.body && cres.body.disabled === false;
          ui.partyStep = 1;
          ui.party = { locationId: '', date: '', time: '', packageId: '', slotId: '', guestCount: 0, addons: [], clientKey: '', waiverOk: false };
          ui.partyCatalogLive = null;
          var tipLine = ' Tips are appreciated but never expected. You can tip party staff in cash, or by credit card on the on-site Square terminal.';
          toast('ok', (completed
            ? 'Party booked (preview). Nothing was charged.'
            : 'Party held. The school will confirm and arrange payment. Nothing was charged.') + tipLine);
          render();
        });
    });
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
    if (uiLib.dataMode() === 'live' && uiLib.token() && window.CrmWaiverEasy) return liveDocuments();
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

  function liveDocuments() {
    var pack = ui.liveWaivers;
    if (!pack) {
      uiLib.api('/v1/family/waivers').then(function (res) {
        ui.liveWaivers = res.ok ? res.body : { on: false, students: [], failed: true };
        render();
      });
      return '<h1>Documents</h1><p class="quiet">Loading waivers…</p>';
    }
    if (ui.waiverScreen === 'sign' && ui.easyPlan) return window.CrmWaiverEasy.html(ui.easyPlan);
    var needs = (pack.students || []).filter(function (row) { return row.needsSign; });
    var signed = (pack.students || []).filter(function (row) { return row.signed; });
    if (!pack.on) return '<h1>Documents</h1><p class="quiet">Waiver signing is not turned on yet.</p>';
    return '<h1>Documents</h1><p class="lede">Sign once for each student. A later booking will not ask again.</p>' +
      (needs.length ? needs.map(function (row) {
        return '<article class="card"><h3>' + esc(row.firstName + ' ' + row.lastName) + '</h3><button type="button" class="big primary" data-act="easy-open" data-id="' + esc(row.memberId) + '">Sign</button></article>';
      }).join('') : '<p class="quiet">Nothing waiting.</p>') +
      (signed.length ? '<h2>Signed</h2>' + signed.map(function (row) { return '<p>' + esc(row.firstName + ' ' + row.lastName) + ' · signed</p>'; }).join('') : '');
  }

  function openEasySign(memberIds, after) {
    var pack = ui.liveWaivers;
    var students = ((pack && pack.students) || []).filter(function (row) { return memberIds.indexOf(row.memberId) >= 0 && row.needsSign; });
    if (!students.length) { if (after) after(); return; }
    ui.waiverScreen = 'sign';
    ui.easyAfter = after || null;
    ui.easyPlan = {
      method: 'drawn',
      signerName: students[0].signerName || '',
      submitLabel: after ? 'Sign and continue' : 'Sign',
      students: students,
      waiver: students[0].waiver,
      memberIds: students.map(function (row) { return row.memberId; }),
    };
    if (ui.tab !== 'documents' && !after) ui.tab = 'documents';
    render();
    window.CrmWaiverEasy.mount(document);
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

  // Rank-gated content library (GET /v1/content). The member sees items their rank has
  // unlocked; the backend does the gating. System + rank index are derived best-effort
  // from the member's belt — a miss defaults LOW, so a member never sees too much.
  function memberSystemOf(who) {
    var p = String((who && (who.program || who.belt)) || '').toLowerCase();
    if (p.indexOf('mini') !== -1) return 'mini_tigers';
    if (p.indexOf('tiger') !== -1) return 'tigers';
    return 'taekwondo';
  }
  function memberRankIndexOf(who) {
    try {
      var belts = window.CrmBelts;
      if (belts && belts.ladder) {
        var ladder = belts.ladder('taekwondo') || [];
        for (var i = 0; i < ladder.length; i++) {
          if (ladder[i].name && who && who.belt && ladder[i].name.toLowerCase().indexOf(String(who.belt).toLowerCase()) === 0) return ladder[i].index != null ? ladder[i].index : i;
        }
      }
    } catch (e) { /* default low */ }
    return 0;
  }
  function contentLibLive() { return uiLib.dataMode() === 'live' && uiLib.token(); }
  function loadContentLib(who) {
    if (!contentLibLive() || ui.contentLibLoaded) return;
    ui.contentLibLoaded = true;
    uiLib.api('/v1/content?system=' + encodeURIComponent(memberSystemOf(who)) + '&rankIndex=' + memberRankIndexOf(who)).then(function (res) {
      if (res.ok && res.body && res.body.items) { ui.contentLib = res.body.items; render(); }
    });
  }
  var CONTENT_SAMPLE = [
    { id: 's1', title: 'Front stance — fundamentals', kind: 'video', system: 'shared', minRankIndex: 0 },
    { id: 's2', title: 'Your first form, step by step', kind: 'video', system: 'taekwondo', minRankIndex: 0 },
    { id: 's3', title: 'Belt-care & tying guide (PDF)', kind: 'document', system: 'shared', minRankIndex: 0 },
  ];
  function rankLibrarySection(who) {
    var live = contentLibLive();
    if (live) loadContentLib(who);
    var items = live ? (ui.contentLib || []) : CONTENT_SAMPLE;
    if (!items.length) return '';
    var rows = items.map(function (it) {
      var icon = it.kind === 'document' ? 'card' : it.kind === 'link' ? 'spark' : 'play';
      var player = '';
      if (live && it.kind === 'video') {
        var src = it.playerUrl || '';
        if (!src && it.vimeoId) {
          src = 'https://player.vimeo.com/video/' + encodeURIComponent(it.vimeoId) +
            '?badge=0&autopause=0&player_id=0&texttrack=false' +
            (it.vimeoHash ? '&h=' + encodeURIComponent(it.vimeoHash) : '');
        }
        player = src
          ? '<div class="cinema"><iframe class="video" src="' + esc(src) + '" title="' + esc(it.title) + '" allow="fullscreen" allowfullscreen></iframe></div>'
          : '<div class="meta">Coming soon</div>';
      }
      return '<div class="card lib-item"><span class="theme-badge">' + uiLib.icon(icon) + esc(it.kind) + '</span><h3>' + esc(it.title) + '</h3>' +
        player +
        (it.kind !== 'video' && it.url ? '<a class="textbtn" href="' + (/^https:\/\//.test(it.url) ? esc(it.url) : '#') + '" target="_blank" rel="noopener">Open</a>' : (player ? '' : '<div class="meta">Unlocked for your rank</div>')) + '</div>';
    }).join('');
    return '<h2>Your library</h2><p class="lede">Content unlocked for ' + esc(who.first || who.belt || 'your') + '’s rank.' + (live ? '' : ' Sample items.') + '</p>' + rows;
  }

  function loadPractice(who) {
    if (!who || who.role === 'parent' || !uiLib.token()) return;
    if (ui.practiceFor === who.id && (ui.practice || ui.practiceLoading)) return;
    ui.practiceFor = who.id;
    ui.practice = null;
    ui.practiceLoading = true;
    uiLib.api('/v1/members/' + encodeURIComponent(who.id) + '/resources').then(function (res) {
      if (ui.practiceFor !== who.id) return;
      ui.practiceLoading = false;
      ui.practice = res.ok && res.body ? res.body : { lessons: [], cycle: null, unavailable: true };
      render();
    });
  }
  function practicePlayers(lesson) {
    var clips = lesson.clips && lesson.clips.length ? lesson.clips : null;
    if (clips) {
      return clips.map(function (clip) {
        var label = clip.label ? '<div class="meta">' + esc(clip.label) + '</div>' : '';
        return label + '<div class="cinema"><iframe class="video" src="' + esc(clip.playerUrl) + '" title="' + esc(clip.label || lesson.title) + '" allow="fullscreen" allowfullscreen></iframe><div class="playcap">' + uiLib.icon('play') + ' Play</div></div>';
      }).join('');
    }
    if (lesson.playerUrl) {
      return '<div class="cinema"><iframe class="video" src="' + esc(lesson.playerUrl) + '" title="' + esc(lesson.title) + '" allow="fullscreen" allowfullscreen></iframe><div class="playcap">' + uiLib.icon('play') + ' Play</div></div>';
    }
    return '';
  }
  function comingSoon(who, theme) {
    return '<h1>Practice at home</h1><p class="lede">' + esc(who.belt) + ' belt · ' + esc(theme) + (/not set yet/.test(theme) ? '' : ' cycle') + '</p>' +
      '<div class="card"><h3>Coming soon</h3><p>This cycle’s videos are not posted yet.</p></div>';
  }
  function practice(who) {
    var theme = rules.cycleTheme(store.today);
    var library = rankLibrarySection(who);
    if (who.program === 'Go Ninja') {
      return '<h1>Practice at home</h1><div class="card"><h3>Coming soon</h3><p>Go Ninja practice videos are not posted yet.</p></div>' + library;
    }
    if (uiLib.dataMode() === 'live') {
      if (!uiLib.token()) {
        return '<h1>Practice at home</h1><p class="lede">Sign in to load this cycle’s videos.</p>' + library;
      }
      if (who.role === 'parent') {
        return '<h1>Practice at home</h1><p class="lede">Tap a student. Videos follow their belt and this cycle.</p>' + library;
      }
      loadPractice(who);
      var pack = ui.practiceFor === who.id ? ui.practice : null;
      if (!pack) return '<h1>Practice at home</h1><p class="lede">Loading videos…</p>' + library;
      var cycle = pack.cycle || {};
      var cycleName = cycle.theme || theme;
      if (pack.unavailable) {
        return '<h1>Practice at home</h1><p class="lede">' + esc(who.belt) + ' belt · ' + esc(cycleName) + ' cycle</p><div class="card"><h3>Coming soon</h3><p>Videos load for a signed-in member. Nothing was charged.</p></div>' + library;
      }
      if (pack.comingSoon) return comingSoon(who, cycleName) + library;
      var lessons = pack.lessons || [];
      if (!lessons.length) return '<h1>Practice at home</h1><p class="lede">Tap a student. Videos follow their belt and this cycle.</p>' + library;
      return '<h1>Practice at home</h1><p class="lede">' + esc(who.belt) + ' belt · ' + esc(cycleName) + ' cycle</p>' +
        lessons.map(function (lesson, index) {
          var id = (lesson.level || 'lesson') + '|' + (lesson.slot || index);
          var key = who.id + '|' + store.today + '|' + id;
          var done = !!store.practiced[key];
          var players = practicePlayers(lesson);
          var note = !players && lesson.note ? '<p>' + esc(lesson.note) + '</p>' : '';
          var soon = !players && !lesson.note ? '<div class="meta">Coming soon</div>' : '';
          return '<div class="card"><span class="theme-badge">' + uiLib.icon('spark') + esc(cycleName) + '</span><h3>' + esc(lesson.title) + '</h3><div class="meta">' + esc(lesson.meta || '') + '</div>' +
            players + note + soon +
            '<button type="button" class="big' + (done ? ' ok' : '') + '" data-act="practiced" data-id="' + esc(id) + '">' + (done ? 'Practiced today' : 'Mark practiced today') + '</button></div>';
        }).join('') + library;
    }
    if (!window.CrmCycles.at(store.today).videos) return comingSoon(who, theme) + library;
    var videos = rules.videosFor(who, theme);
    if (!videos.length) return '<h1>Practice at home</h1><p class="lede">Tap a student. Videos follow their belt and this cycle.</p>' + library;
    return '<h1>Practice at home</h1><p class="lede">' + esc(who.belt) + ' belt · ' + esc(theme) + ' cycle</p>' +
      videos.map(function (video) {
        var key = who.id + '|' + store.today + '|' + video.id;
        var done = !!store.practiced[key];
        return '<div class="card"><span class="theme-badge">' + uiLib.icon('spark') + esc(theme) + '</span><h3>' + esc(video.title) + '</h3><div class="meta">' + esc(video.meta) + '</div>' +
          '<div class="cinema"><iframe class="video" src="' + esc(rules.vimeoUrl) + '" title="' + esc(video.title) + '" allow="fullscreen" allowfullscreen></iframe><div class="playcap">' + uiLib.icon('play') + ' Play</div></div>' +
          '<button type="button" class="big' + (done ? ' ok' : '') + '" data-act="practiced" data-id="' + esc(video.id) + '">' + (done ? 'Practiced today' : 'Mark practiced today') + '</button></div>';
      }).join('') + library;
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
    if (act === 'easy-open') {
      var openId = el.getAttribute('data-id');
      var start = function () { openEasySign([openId]); };
      if (ui.liveWaivers) start();
      else uiLib.api('/v1/family/waivers').then(function (pack) { ui.liveWaivers = pack.ok ? pack.body : { students: [] }; start(); });
      return;
    }
    if (act === 'easy-method' && ui.easyPlan) { ui.easyPlan.method = el.getAttribute('data-id') || 'drawn'; window.CrmWaiverEasy.clear(); render(); window.CrmWaiverEasy.mount(document); return; }
    if (act === 'easy-clear') { window.CrmWaiverEasy.clear(); render(); window.CrmWaiverEasy.mount(document); return; }
    if (act === 'easy-submit' && ui.easyPlan) {
      var mark = window.CrmWaiverEasy.read(document);
      ui.easyPlan.busy = true;
      render();
      uiLib.api('/v1/family/waivers/sign', { method: 'POST', body: { memberIds: ui.easyPlan.memberIds, method: mark.method, initials: mark.initials, points: mark.points, versionId: ui.easyPlan.waiver && ui.easyPlan.waiver.versionId } }).then(function (res) {
        ui.easyPlan.busy = false;
        if (!res.ok) { toast('bad', (res.body && res.body.error && res.body.error.message) || 'The waiver was not saved.'); render(); return; }
        ui.liveWaivers = null;
        ui.waiverScreen = '';
        var next = ui.easyAfter;
        ui.easyAfter = null;
        ui.easyPlan = null;
        toast('ok', 'Waiver signed.');
        if (next) next();
        else render();
      });
      return;
    }
    if (window.CrmWaivers && window.CrmWaivers.handle(act, el, waiverCtx())) return;
    if (window.CrmPulse && window.CrmPulse.handle(act, el, memberPulseCtx(who))) return;
    if (window.CrmMyHold && window.CrmMyHold.handle(act, el, holdCtx(who))) return;
    if (window.CrmMySplit && window.CrmMySplit.handle(act, el, holdCtx(who))) return;
    if (uiLib.handleAuthAct(act, function (tone, text) {
      if (tone === 'ok' && (act === 'auth-code' || act === 'auth-token' || act === 'sign-out')) pullLive();
      toast(tone, text);
    })) return;
    if (act === 'data-mode') {
      uiLib.setDataMode(el.getAttribute('data-mode'));
      if (uiLib.dataMode() !== 'live') {
        ui.catalog = null;
        ui.practice = null;
        ui.practiceFor = '';
        ui.practiceLoading = false;
      }
      ui.signOpen = false;
      pullLive();
      render();
      return;
    }
    if (act === 'sign-open') { ui.signOpen = true; render(); return; }
    if (act === 'rank-open') { ui.rankPanel = el.getAttribute('data-id'); ui.rankPick = ''; ui.more = false; render(); return; }
    if (act === 'rank-close') { ui.rankPanel = null; ui.rankPick = ''; render(); return; }
    if (act === 'rank-pick') { ui.rankPick = el.getAttribute('data-key'); render(); return; }
    if (act === 'rank-submit') { submitRank(el.getAttribute('data-id')); return; }
    if (window.CrmProfile && window.CrmProfile.handle(act, el, { toast: toast, render: render, today: store.today, mode: 'parent', ui: ui, memberId: who.id })) return;
    if (act === 'close-more') { ui.more = false; render(); return; }
    if (act === 'connect') { ui.more = false; ui.connect = true; render(); return; }
    if (act === 'connect-off') { uiLib.setDataMode('demo'); ui.catalog = null; ui.connect = false; toast('ok', 'Back on Demo. The sample studio stays on this device.'); return; }
    if (act === 'reset-preview') { store = uiLib.reset(); if (window.CrmProfile) window.CrmProfile.reset(); ui.connect = false; ui.cart = []; ui.catalog = null; toast('ok', 'Sample data is fresh.'); return; }
    if (act === 'person') {
      store.personId = el.getAttribute('data-id');
      ui.practice = null;
      ui.practiceFor = '';
      ui.practiceLoading = false;
      ui.contentLibLoaded = false;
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
    if (act === 'product-open') {
      ui.product = el.getAttribute('data-sku');
      // A suggestion also knows the size they had last time.
      if (el.getAttribute('data-size')) ui.sizes[ui.product] = el.getAttribute('data-size');
      if (ui.tab !== 'shop') goTab('shop'); else render();
      return;
    }
    if (act === 'custom-open') { openCustom(el.getAttribute('data-id'), el.getAttribute('data-child') || '', el.getAttribute('data-style') || '', el.getAttribute('data-size') || ''); ui.tab = 'shop'; render(); window.scrollTo(0, 0); return; }
    if (act === 'product-back') { ui.product = ''; render(); return; }
    if (act === 'size') { ui.sizes[el.getAttribute('data-sku')] = el.getAttribute('data-size'); render(); return; }
    if (act === 'add-item') {
      var sku = el.getAttribute('data-sku');
      var item = findItem(sku);
      if (!item) return;
      var hasVariants = (item.variants || []).length > 0;
      var variant = hasVariants ? ui.sizes[sku] : '';
      if (hasVariants && !variant) return;
      if (item.stockStatus === 'out') { toast('bad', 'That item is out of stock.'); return; }
      var mode = defaultMode(item);
      var existing = ui.cart.filter(function (line) { return line.sku === sku && line.variant === variant && line.mode === mode; })[0];
      if (existing) existing.qty += 1;
      else ui.cart.push({ sku: sku, variant: variant, qty: 1, mode: mode });
      ui.product = '';
      toast('ok', item.name + ' added to your bag.');
      return;
    }
    if (act === 'line-inc') { var li = Number(el.getAttribute('data-i')); if (ui.cart[li]) ui.cart[li].qty += 1; render(); return; }
    if (act === 'line-dec') {
      var ld = Number(el.getAttribute('data-i'));
      if (ui.cart[ld]) { ui.cart[ld].qty -= 1; if (ui.cart[ld].qty <= 0) ui.cart.splice(ld, 1); }
      render();
      return;
    }
    if (act === 'line-remove') { var lr = Number(el.getAttribute('data-i')); if (ui.cart[lr]) ui.cart.splice(lr, 1); render(); return; }
    if (act === 'line-mode') {
      if (ui.cart.some(function (l) { return l.mode === 'ship_to_home'; })) readAddress();
      var lm = Number(el.getAttribute('data-i'));
      if (ui.cart[lm]) ui.cart[lm].mode = el.getAttribute('data-mode');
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
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        uiLib.api('/v1/class-bookings', {
          method: 'POST',
          body: { sessionId: classId, memberId: who.id },
        }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was booked.'); return; }
          if (res.status === 503 || (res.body && res.body.error && res.body.error.code === 'booking_disabled')) {
            toast('bad', 'Booking is not enabled. Nothing was saved.');
            return;
          }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That class could not be booked.');
            return;
          }
          var bookedStatus = res.body && res.body.result === 'waitlist' ? 'waitlist' : 'booked';
          store.bookings = store.bookings.filter(function (row) { return !(row.classId === classId && row.personId === who.id); });
          store.bookings.push({ classId: classId, personId: who.id, status: bookedStatus, bookingId: res.body && res.body.id });
          save();
          toast('ok', bookedStatus === 'waitlist' ? who.first + ' is on the waitlist.' : 'Booked. ' + who.first + ' is in.');
          loadLiveReservations();
        });
        return;
      }
      store.bookings = store.bookings.filter(function (row) { return !(row.classId === classId && row.personId === who.id); });
      store.bookings.push({ classId: classId, personId: who.id, status: status });
      save();
      toast('ok', status === 'waitlist' ? who.first + ' is on the waitlist.' : 'Booked. ' + who.first + ' is in.');
      return;
    }
    if (act === 'cancel-book') {
      var id = el.getAttribute('data-id');
      var mine = bookingFor(id);
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        if (!mine || !mine.bookingId) { toast('bad', 'That booking is not on the live schedule yet.'); return; }
        uiLib.api('/v1/class-bookings/' + encodeURIComponent(mine.bookingId) + '/cancel', { method: 'POST', body: {} }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was canceled.'); return; }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That booking could not be canceled.');
            return;
          }
          store.bookings.forEach(function (row) {
            if (row.classId === id && row.personId === who.id) row.status = 'cancelled';
          });
          save();
          toast('ok', 'Canceled.');
          loadLiveReservations();
        });
        return;
      }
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
    if (act === 'fam-pick-class') {
      var pcId = el.getAttribute('data-id');
      var pcMember = el.getAttribute('data-member');
      var pcSet = ui.classPick[pcId] || (ui.classPick[pcId] = {});
      if (pcSet[pcMember]) delete pcSet[pcMember]; else pcSet[pcMember] = true;
      render();
      return;
    }
    if (act === 'cancel-book-for') {
      var cbId = el.getAttribute('data-id');
      var cbMember = el.getAttribute('data-member');
      var held = bookingForMember(cbId, cbMember);
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        if (!held || !held.bookingId) { toast('bad', 'That booking is not on the live schedule yet.'); return; }
        uiLib.api('/v1/class-bookings/' + encodeURIComponent(held.bookingId) + '/cancel', { method: 'POST', body: {} }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was canceled.'); return; }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That booking could not be canceled.');
            return;
          }
          store.bookings.forEach(function (row) {
            if (row.classId === cbId && row.personId === cbMember && row.status !== 'cancelled') row.status = 'cancelled';
          });
          save();
          toast('ok', 'Canceled.');
          loadLiveReservations();
        });
        return;
      }
      store.bookings.forEach(function (row) {
        if (row.classId === cbId && row.personId === cbMember && row.status !== 'cancelled') row.status = 'cancelled';
      });
      save();
      toast('ok', 'Canceled.');
      return;
    }
    if (act === 'fam-book-class') {
      var fbId = el.getAttribute('data-id');
      var fbClass = weekClasses().filter(function (cls) { return cls.id === fbId; })[0];
      if (!fbClass) return;
      var fbPicks = ui.classPick[fbId] || {};
      var livePickIds = studentsForClass(fbClass).filter(function (member) {
        return fbPicks[member.id] && !bookingForMember(fbId, member.id);
      }).map(function (member) { return member.id; });
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        if (!livePickIds.length) { toast('bad', 'Pick at least one person.'); return; }
        uiLib.api('/v1/family/class-bookings', { method: 'POST', body: { sessionId: fbId, memberIds: livePickIds } }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was booked.'); return; }
          if (!res.ok && res.body && res.body.error && res.body.error.code === 'waiver_required') {
            uiLib.api('/v1/family/waivers').then(function (pack) {
              ui.liveWaivers = pack.ok ? pack.body : ui.liveWaivers;
              openEasySign(livePickIds, function () {
                uiLib.api('/v1/family/class-bookings', { method: 'POST', body: { sessionId: fbId, memberIds: livePickIds } }).then(function (again) {
                  if (!again.ok) { toast('bad', (again.body && again.body.error && again.body.error.message) || 'That booking could not be saved.'); return; }
                  toast('ok', 'Booked.');
                  loadLiveReservations();
                });
              });
            });
            return;
          }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That booking could not be saved.');
            return;
          }
          var booking = res.body && res.body.booking;
          if (booking && booking.mode === 'preview') {
            toast('bad', 'Booking is not enabled. Nothing was saved.');
            return;
          }
          (booking && booking.results || []).forEach(function (row) {
            if (row.result !== 'booked' && row.result !== 'waitlisted') return;
            store.bookings = store.bookings.filter(function (heldRow) { return !(heldRow.classId === fbId && heldRow.personId === row.memberId); });
            store.bookings.push({
              classId: fbId,
              personId: row.memberId,
              status: row.result === 'waitlisted' ? 'waitlist' : 'booked',
              bookingId: row.bookingId,
            });
          });
          ui.classPick[fbId] = {};
          save();
          var failed = (booking && booking.results || []).filter(function (row) { return row.result === 'failed' || row.result === 'unavailable'; });
          if (failed.length) toast('bad', failed[0].message || 'Some members could not be booked.');
          else toast('ok', ((booking && booking.booked) || 0) + ' booked' + ((booking && booking.waitlisted) ? ', ' + booking.waitlisted + ' on the waitlist' : '') + '.');
          loadLiveReservations();
        });
        return;
      }
      var booked = 0;
      var waited = 0;
      var blockedCount = 0;
      studentsForClass(fbClass).forEach(function (member) {
        if (!fbPicks[member.id] || bookingForMember(fbId, member.id)) return;
        var seats = rules.seatsLeft(fbClass, store.bookings);
        var wantWait = seats <= 0;
        var offer = classOfferFor(member, fbClass, wantWait);
        if (offer && !offer.ok && offer.code !== 'full') { blockedCount += 1; return; }
        var status = wantWait ? 'waitlist' : 'booked';
        store.bookings.push({ classId: fbId, personId: member.id, status: status });
        if (status === 'waitlist') waited += 1; else booked += 1;
      });
      ui.classPick[fbId] = {};
      save();
      var msg = booked + waited === 0 ? (blockedCount ? 'No one could be booked.' : 'Pick at least one person.')
        : (booked + ' booked' + (waited ? ', ' + waited + ' on the waitlist' : '') + '.');
      toast(booked + waited === 0 ? 'bad' : 'ok', msg);
      render();
      return;
    }
    if (act === 'fam-pick-event') {
      var peId = el.getAttribute('data-id');
      var peMember = el.getAttribute('data-member');
      var peSet = ui.eventPick[peId] || (ui.eventPick[peId] = {});
      if (peSet[peMember]) delete peSet[peMember]; else peSet[peMember] = true;
      render();
      return;
    }
    if (act === 'event-off-for') {
      var eoId = el.getAttribute('data-id');
      var eoMember = el.getAttribute('data-member');
      store.eventSignups = store.eventSignups.filter(function (row) { return !(row.eventId === eoId && row.personId === eoMember); });
      save();
      toast('ok', 'Signup removed.');
      return;
    }
    if (act === 'fam-register-event') {
      var feId = el.getAttribute('data-id');
      // Resolve the event from any eligible member's portal (brands can differ).
      var feEvent = portalEvents(who).filter(function (e) { return e.id === feId; })[0] || null;
      if (!feEvent) {
        familyStudents().some(function (m) {
          var hit = portalEvents(m).filter(function (e) { return e.id === feId; })[0];
          if (hit) { feEvent = hit; return true; }
          return false;
        });
      }
      if (!feEvent) return;
      var fePicks = ui.eventPick[feId] || {};
      var liveEventIds = studentsForEvent(feEvent).filter(function (member) {
        return fePicks[member.id] && !eventSignedFor(feId, member.id);
      }).map(function (member) { return member.id; });
      if (uiLib.dataMode() === 'live' && uiLib.token()) {
        if (!liveEventIds.length) { toast('bad', 'Pick at least one person.'); return; }
        if (Number(feEvent.memberPriceCents) > 0) {
          toast('bad', 'This event has a fee. Call the school to sign up and pay. Nothing was booked.');
          return;
        }
        uiLib.api('/v1/family/event-registrations', { method: 'POST', body: { eventId: feId, memberIds: liveEventIds } }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was registered.'); return; }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That registration could not be saved.');
            return;
          }
          var registration = res.body && res.body.registration;
          if (!registration || registration.persisted !== true) {
            toast('bad', 'Event registration is not enabled. Nothing was saved.');
            return;
          }
          liveEventIds.forEach(function (memberId) {
            store.eventSignups.push({ eventId: feId, personId: memberId });
          });
          ui.eventPick[feId] = {};
          save();
          var waiting = Number(registration.waitlisted) || 0;
          toast('ok', waiting === liveEventIds.length ? 'The event is full. You are on the waitlist.' : (liveEventIds.length - waiting === 1 ? '1 person is signed up.' : (liveEventIds.length - waiting) + ' people are signed up.') + (waiting ? ' ' + waiting + ' on the waitlist.' : ''));
          loadLiveReservations();
        });
        return;
      }
      var signed = 0;
      studentsForEvent(feEvent).forEach(function (member) {
        if (!fePicks[member.id] || eventSignedFor(feId, member.id)) return;
        store.eventSignups.push({ eventId: feId, personId: member.id });
        signed += 1;
      });
      ui.eventPick[feId] = {};
      save();
      toast(signed ? 'ok' : 'bad', signed ? (signed === 1 ? '1 person is signed up.' : signed + ' people are signed up.') : 'Pick at least one person.');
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
      var liveEvent = portalEvents(who).filter(function (e) { return e.id === eventId; })[0];
      if (uiLib.dataMode() === 'live' && uiLib.token() && act === 'event-go') {
        if (liveEvent && Number(liveEvent.memberPriceCents) > 0) {
          toast('bad', 'This event has a fee. Call the school to sign up and pay. Nothing was booked.');
          return;
        }
        uiLib.api('/v1/family/event-registrations', { method: 'POST', body: { eventId: eventId, memberIds: [who.id] } }).then(function (res) {
          if (res.offline) { toast('bad', 'The live API is offline. Nothing was registered.'); return; }
          if (!res.ok) {
            toast('bad', (res.body && res.body.error && res.body.error.message) || 'That registration could not be saved.');
            return;
          }
          var registration = res.body && res.body.registration;
          if (!registration || registration.persisted !== true) {
            toast('bad', 'Event registration is not enabled. Nothing was saved.');
            return;
          }
          store.eventSignups = store.eventSignups.filter(function (row) { return !(row.eventId === eventId && row.personId === who.id); });
          store.eventSignups.push({ eventId: eventId, personId: who.id });
          save();
          toast('ok', Number(registration.waitlisted) ? 'The event is full. ' + who.first + ' is on the waitlist.' : who.first + ' is signed up.');
          loadLiveReservations();
        });
        return;
      }
      store.eventSignups = store.eventSignups.filter(function (row) { return !(row.eventId === eventId && row.personId === who.id); });
      if (act === 'event-go') store.eventSignups.push({ eventId: eventId, personId: who.id });
      save();
      toast('ok', act === 'event-go' ? who.first + ' is signed up.' : 'Signup removed.');
      return;
    }
    if (act === 'party-school') {
      var pickedLoc = el.getAttribute('data-id');
      ui.party = { locationId: pickedLoc, date: rules.partyDates(store.today)[0], time: '', packageId: '', slotId: '', guestCount: 0, addons: [], clientKey: '', waiverOk: false };
      ui.partyCatalogLive = null;
      ui.partyBooking = null;
      ui.partyStep = 2;
      loadPartyCatalog(pickedLoc);
      render();
      return;
    }
    if (act === 'party-date') { ui.party.date = el.getAttribute('data-date'); ui.party.time = ''; render(); return; }
    if (act === 'party-time') { ui.party.time = el.getAttribute('data-time'); render(); return; }
    if (act === 'party-pack') { ui.party.packageId = el.getAttribute('data-id'); render(); return; }
    if (act === 'party-slot') { ui.party.slotId = el.getAttribute('data-id'); render(); return; }
    if (act === 'party-pack-live') {
      ui.party.packageId = el.getAttribute('data-id');
      // Clamp the guest count to the chosen package's capacity.
      var cp = partyCatalogPackage(ui.party.packageId);
      if (cp && cp.guestCapacity != null && Number(ui.party.guestCount) > cp.guestCapacity) ui.party.guestCount = cp.guestCapacity;
      render();
      return;
    }
    if (act === 'party-addon') {
      var aid = el.getAttribute('data-id');
      var at = ui.party.addons.indexOf(aid);
      if (at >= 0) ui.party.addons.splice(at, 1); else ui.party.addons.push(aid);
      render();
      return;
    }
    if (act === 'party-live-waiver') { ui.party.waiverOk = !!el.checked; render(); return; }
    if (act === 'party-back') { ui.partyStep = Math.max(1, ui.partyStep - 1); render(); return; }
    if (act === 'party-next') { ui.partyStep = 3; render(); return; }
    if (act === 'party-confirm') { confirmParty(who); return; }
    if (act === 'party-confirm-live') { confirmPartyLive(who); return; }
    if (act === 'refer-invite') { sendReferralInvite(who); return; }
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
    if (act === 'pay-balance') { payBalancePreview(); return; }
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

  // Preview a payment of the outstanding balance. The server routes this through
  // the existing gated charge path, which stays blocked while charges are off, so
  // nothing is ever charged. We only surface the preview.
  function payBalancePreview() {
    var mb = ui.memberBilling;
    var cents = mb && mb.balance ? mb.balance.outstandingCents : 0;
    if (!cents || cents <= 0) { toast('ok', 'Nothing is due. Nothing was charged.'); return; }
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) {
      ui.payPreview = 'Preview only. Sign in to the live sandbox to preview a real payment. Nothing was charged.';
      toast('ok', 'Preview only. Nothing was charged.');
      return;
    }
    toast('ok', 'Previewing the payment…');
    uiLib.api('/v1/me/billing/pay', { method: 'POST', body: { amountCents: cents } }).then(function (res) {
      if (res.offline) { ui.payPreview = 'The sandbox API is offline. Nothing was charged.'; render(); return; }
      if (res.ok && res.body && res.body.charged === false) {
        ui.payPreview = 'Payment preview for ' + uiLib.money(res.body.amountCents) +
          '. Charges are gated off — nothing was charged.';
      } else {
        ui.payPreview = 'The sandbox would not take a payment right now. Nothing was charged.';
      }
      render();
    }).catch(function () {
      ui.payPreview = 'Could not reach the sandbox. Nothing was charged.';
      render();
    });
  }

  // Sample family only. Real families change cards on the members site.
  function saveCard() {
    var expEl = document.getElementById('card-exp');
    store.card = { brand: 'Visa', exp: (expEl && expEl.value.trim()) || store.card.exp, token: 'sandbox-accept-preview' };
    ui.cardOpen = false;
    save();
    toast('ok', 'Sample card saved. The card number was not stored.');
    render();
  }

  function placeOrder(who) {
    if (shopAtDesk()) { toast('bad', 'Ask at the front desk to buy this.'); return; }
    if (!ui.cart.length) { toast('bad', 'Add an item first.'); return; }
    if (who.role === 'parent') { toast('bad', 'Tap a student first, then place the order for them.'); return; }
    var groups = cartGroups();
    var address = null;
    if (groups.ship_to_home) {
      address = readAddress();
      if (!address.line1 || !address.city || !/^[A-Z]{2}$/.test(address.region) || !/^[0-9]{5}$/.test(address.postal)) {
        toast('bad', 'Add a street, city, state, and ZIP for the shipped items.');
        return;
      }
    }
    var pickup = ui.pickupSchool;
    // One preview order per fulfillment group — pickup, ship, and digital stay
    // separate the way they would in real fulfillment.
    MODE_GROUPS.forEach(function (mode) {
      var entries = groups[mode];
      if (!entries) return;
      var lines = entries.map(function (e) {
        return { name: e.item ? e.item.name : e.line.sku, variant: e.line.variant, qty: e.line.qty, lineCents: cartLineCents(e.line) };
      });
      var subtotal = lines.reduce(function (sum, l) { return sum + l.lineCents; }, 0);
      var shipping = mode === 'ship_to_home' ? data.shippingCents : 0;
      store.orders.unshift({
        id: 'local-' + mode + '-' + Date.now(),
        personId: who.id,
        lines: lines,
        // orderStatusLabel only knows pickup/ship; a digital item reads as delivered.
        fulfillmentMethod: mode === 'studio_pickup' ? 'studio_pickup' : 'ship_to_home',
        pickupLocationId: mode === 'studio_pickup' ? pickup : null,
        shippingAddress: mode === 'ship_to_home' ? address : null,
        shippingCents: shipping,
        trackingNumber: null,
        fulfillmentStatus: mode === 'studio_pickup' ? 'ordered' : mode === 'digital' ? 'delivered' : 'ordered',
        subtotalCents: subtotal,
        totalCents: subtotal + shipping,
        digital: mode === 'digital',
      });
    });
    ui.cart = [];
    save();
    toast('ok', 'Preview order placed. Nothing was charged.');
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

  function applyLiveReservations(body) {
    if (!body) return;
    var upcoming = (body.upcoming && body.upcoming.bookings) || [];
    var past = (body.past && body.past.bookings) || [];
    store.bookings = upcoming.concat(past).map(function (row) {
      return {
        classId: row.sessionId,
        personId: row.memberId,
        status: row.status === 'waitlist' ? 'waitlist' : (row.status === 'cancelled' ? 'cancelled' : row.status),
        bookingId: row.id,
        source: row.source || null,
      };
    });
    var eventsUp = (body.upcoming && body.upcoming.events) || [];
    store.eventSignups = eventsUp.filter(function (row) { return row.status !== 'cancelled'; }).map(function (row) {
      return { eventId: row.eventId, personId: row.memberId, registrationId: row.id, source: row.source || null };
    });
    ui.liveReservations = body;
    save();
  }

  function loadLiveReservations() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) return;
    uiLib.api('/v1/family/reservations').then(function (res) {
      if (res.ok && res.body) {
        applyLiveReservations(res.body);
        render();
      }
    });
  }

  function loadLiveScheduleAndEvents() {
    if (uiLib.dataMode() !== 'live' || !uiLib.token()) return;
    var from = rules.addDays(store.today, -7);
    var to = rules.addDays(store.today, 21);
    uiLib.api('/v1/family/schedule?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to)).then(function (res) {
      if (res.ok && res.body && res.body.sessions) {
        ui.liveSessions = res.body.sessions.map(mapLiveSession);
        ui.liveCanceled = (res.body.canceled || []).map(function (row) {
          return { date: chicagoParts(row.startsAt).date, time: chicagoParts(row.startsAt).time, title: row.title, locationId: row.locationId, reason: row.reason || '' };
        });
        render();
      }
    });
    uiLib.api('/v1/family/events').then(function (res) {
      if (res.ok && res.body && res.body.events) {
        ui.liveEvents = res.body.events.map(function (row) {
          return {
            id: row.id,
            title: row.title || row.name,
            date: row.date,
            endDate: row.endDate,
            time: row.time,
            locationId: row.locationId,
            allSchools: row.allSchools === true || row.all_schools === true || !row.locationId,
            showInLvlupMemberPortal: row.showInLvlupMemberPortal === true,
            brand: row.brand,
            eventType: row.eventType,
            type: row.eventType,
            blurb: row.blurb || '',
            memberPriceCents: row.memberPriceCents || 0,
            // "Sign-up opens soon" when no price is set, or why sign-up is closed. The server refuses it too.
            signupNote: row.signupNote || '',
          };
        });
        render();
      }
    });
    loadLiveReservations();
  }

  function pullLive() {
    if (window.CrmMyHold) window.CrmMyHold.load(holdCtx(person()));
    if (window.CrmMySplit) window.CrmMySplit.load(holdCtx(person()));
    if (uiLib.dataMode() !== 'live') {
      ui.liveNote = '';
      ui.catalog = null;
      ui.custom = null;
      ui.picks = null;
      ui.billingLive = null;
      ui.practice = null;
      ui.practiceFor = '';
      ui.practiceLoading = false;
      ui.liveSessions = null;
      ui.liveEvents = null;
      ui.liveReservations = null;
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
    // The public member storefront read (#178): grouped, with photoUrl + stock.
    // Falls back to the older /v1/pro-shop/items shape, then the sample catalog.
    function mapCatalogItem(item) {
      return {
        id: item.id || item.sku,
        sku: item.sku,
        name: item.name,
        brand: item.brand,
        category: item.category,
        description: item.description,
        priceCents: item.priceCents,
        photoUrl: item.photoUrl || null,
        variants: item.variants || [],
        fulfillmentModes: item.fulfillmentModes || [],
        stockStatus: item.stockStatus != null ? item.stockStatus : null,
      };
    }
    uiLib.api('/v1/shop/catalog').then(function (res) {
      if (!res.offline && res.ok && res.body && res.body.groups) {
        var flat = [];
        res.body.groups.forEach(function (g) { (g.items || []).forEach(function (it) { flat.push(mapCatalogItem(it)); }); });
        ui.catalog = flat.length ? flat : null;
        ui.liveNote = res.body.charges === false ? 'Live sandbox catalog. Charges are off.' : 'Catalog loaded. This page will not send a charge.';
        render();
        return;
      }
      // Fallback to the staff items endpoint.
      uiLib.api('/v1/pro-shop/items').then(function (res2) {
        if (res2.offline || !res2.ok || !res2.body || !res2.body.items) {
          ui.catalog = null;
          if (res2.offline) ui.liveNote = 'The sandbox API is offline. Showing the sample catalog. Nothing was charged.';
          render();
          return;
        }
        ui.catalog = res2.body.items.map(mapCatalogItem);
        ui.liveNote = res2.body.charges === false ? 'Live sandbox catalog. Charges are off.' : 'Catalog loaded. This page will not send a charge.';
        render();
      });
    });
    if (!uiLib.token()) return;
    if (window.CrmShopCustom) loadCustom();
    if (window.CrmShopPicks) loadPicks();
    loadLiveScheduleAndEvents();
    // Real referral invites for this family (masked contacts + reward state).
    uiLib.api('/v1/referrals/invites').then(function (res) {
      if (res.ok && res.body && res.body.invites) { ui.referLive = res.body; render(); }
    });
    // Belt progression from the real rank backend (GET /v1/members/:id/rank).
    // Preview member ids are not UUIDs, so this usually 400s and the belt strip
    // falls back to the sample rank — exactly the documented preview behavior.
    (function () {
      var pid = store.personId;
      uiLib.api('/v1/members/' + encodeURIComponent(pid) + '/rank').then(function (res) {
        if (res.ok && res.body && res.body.system) { ui.rankLive[pid] = res.body; render(); }
      });
    })();
    uiLib.api('/v1/financials/summary?scope=all&period=month').then(function (res) {
      if (res.ok && res.body && res.body.tiles) { ui.billingLive = res.body; render(); }
    });
    // Member-scoped billing self-service: history + balance + masked cards.
    uiLib.api('/v1/me/billing').then(function (res) {
      if (res.ok && res.body && res.body.balance) { ui.memberBilling = res.body; render(); }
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
    if (event.target.id === 'pulse-comment' && window.CrmPulse) {
      window.CrmPulse.noteComment(event.target.value);
      return;
    }
    if (event.target.id === 'msg-draft') ui.draft = event.target.value;
    if (event.target.id === 'party-guest') { setPartyGuestCount(event.target.value); updatePartyGuestDependents(); }
  });
  render();
})();
