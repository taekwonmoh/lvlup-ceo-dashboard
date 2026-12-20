/* Go Ninja web flows. Sample studio preview. Nothing is charged. */
(function () {
  var HD = window.HouseholdDiscounts;
  // Movement Academy price comes from the shared price source (older/younger
  // tracks differ). Falls back to the sample rates if prices.js isn't loaded.
  function academyCents(track) {
    var P = (window.CrmPrices && window.CrmPrices.goninja) || {};
    return track === 'obstacle' ? (P.academyAges812Cents || 15900) : (P.academyAges57Cents || 13900);
  }
  // Sample per-child, per-week camp price. The live backend uses each event's own
  // non-member price; this is only the preview fallback when the API isn't reachable.
  var CAMP_WEEK_CENTS = 24900;
  // Optional API base override, e.g. goninja.html?api=http://localhost:8787 to point the
  // camp flow at a running worker. Empty = same origin (the static preview has no worker,
  // so every call falls back to sample data — which is the intended preview behavior).
  var CAMP_API_BASE = (new URLSearchParams(location.search).get('api') || '').replace(/\/+$/, '');
  var AFTER_PRICE = { 1: 8000, 2: 15000, 3: 19500, 4: 24000, 5: 28000 };
  var CHILDREN = [
    { key: 'avery', name: 'Avery Sample' },
    { key: 'jordan', name: 'Jordan Sample' },
    { key: 'casey', name: 'Casey Sample' },
    { key: 'quinn', name: 'Quinn Sample' },
  ];
  var LOCS = [
    { id: 'goninjaW', name: 'Go Ninja Waunakee' },
    { id: 'goninjaV', name: 'Go Ninja Verona' },
  ];
  var TRACKS = [
    { id: 'all', name: 'All tracks' },
    { id: 'little', name: 'Little Ninjas' },
    { id: 'junior', name: 'Junior Ninjas' },
    { id: 'obstacle', name: 'Obstacle Ninjas' },
  ];
  var SLOTS = {
    goninjaW: [
      { id: 'w-little-tue', track: 'little', name: 'Little Ninjas', ages: 'Ages 4–6', day: 'Tue', time: '4:00 PM', spots: 8 },
      { id: 'w-little-sat', track: 'little', name: 'Little Ninjas', ages: 'Ages 4–6', day: 'Sat', time: '9:00 AM', spots: 5 },
      { id: 'w-junior-mon', track: 'junior', name: 'Junior Ninjas', ages: 'Ages 7–9', day: 'Mon', time: '5:00 PM', spots: 6 },
      { id: 'w-junior-wed', track: 'junior', name: 'Junior Ninjas', ages: 'Ages 7–9', day: 'Wed', time: '4:30 PM', spots: 4 },
      { id: 'w-obstacle-thu', track: 'obstacle', name: 'Obstacle Ninjas', ages: 'Ages 10–14', day: 'Thu', time: '5:30 PM', spots: 7 },
      { id: 'w-obstacle-sat', track: 'obstacle', name: 'Obstacle Ninjas', ages: 'Ages 10–14', day: 'Sat', time: '10:15 AM', spots: 3 },
    ],
    goninjaV: [
      { id: 'v-little-mon', track: 'little', name: 'Little Ninjas', ages: 'Ages 4–6', day: 'Mon', time: '4:00 PM', spots: 6 },
      { id: 'v-junior-tue', track: 'junior', name: 'Junior Ninjas', ages: 'Ages 7–9', day: 'Tue', time: '5:15 PM', spots: 5 },
      { id: 'v-junior-thu', track: 'junior', name: 'Junior Ninjas', ages: 'Ages 7–9', day: 'Thu', time: '4:00 PM', spots: 8 },
      { id: 'v-obstacle-wed', track: 'obstacle', name: 'Obstacle Ninjas', ages: 'Ages 10–14', day: 'Wed', time: '5:30 PM', spots: 4 },
      { id: 'v-obstacle-sat', track: 'obstacle', name: 'Obstacle Ninjas', ages: 'Ages 10–14', day: 'Sat', time: '9:30 AM', spots: 6 },
    ],
  };
  var WEEKS = [
    { id: 'w1', n: 1, theme: 'Obstacle Island', dates: 'Jun 14–18' },
    { id: 'w2', n: 2, theme: 'Balance Lab', dates: 'Jun 21–25' },
    { id: 'w3', n: 3, theme: 'Wall Week', dates: 'Jun 28–Jul 2' },
    { id: 'w4', n: 4, theme: 'Speed Trials', dates: 'Jul 6–10' },
    { id: 'w5', n: 5, theme: 'Parkour Lab', dates: 'Jul 13–17' },
    { id: 'w6', n: 6, theme: 'Team Games', dates: 'Jul 20–24' },
    { id: 'w7', n: 7, theme: 'Grip Week', dates: 'Jul 27–31' },
    { id: 'w8', n: 8, theme: 'Ninja Games', dates: 'Aug 3–7' },
    { id: 'w9', n: 9, theme: 'Warp Walls', dates: 'Aug 10–14' },
    { id: 'w10', n: 10, theme: 'Final Course', dates: 'Aug 17–21' },
  ];
  var CAMP_SPOTS = {
    goninjaW: [14, 12, 11, 16, 10, 13, 9, 15, 12, 8],
    goninjaV: [10, 9, 8, 12, 7, 11, 8, 10, 9, 6],
  };
  var SCHOOLS = {
    goninjaW: ['Sample Prairie School', 'Sample Heritage School', 'Sample Arboretum School'],
    goninjaV: ['Sample Glacier School', 'Sample Stoner School', 'Sample Country View School'],
  };
  var RELATIONS = ['Parent', 'Grandparent', 'Neighbor', 'Caregiver', 'Other'];
  var DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

  var state = {
    loc: 'goninjaW',
    flow: 'academy',
    track: 'all',
    academy: [],
    camp: null,
    campWeeks: [],
    campSource: 'sample',
    campLoading: false,
    after: null,
    party: null,
  };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    var sign = n < 0 ? '-' : '';
    var abs = Math.abs(n);
    var dollars = Math.floor(abs / 100).toLocaleString('en-US');
    return sign + '$' + dollars + '.' + String(abs % 100).padStart(2, '0');
  }

  function childName(key) {
    var found = CHILDREN.filter(function (row) { return row.key === key; })[0];
    return found ? found.name : 'Sample child';
  }

  function locName() {
    return LOCS.filter(function (row) { return row.id === state.loc; })[0].name;
  }

  function slots() { return SLOTS[state.loc]; }

  function slotById(id) {
    return slots().filter(function (row) { return row.id === id; })[0] || null;
  }

  function freshAcademy(loc) {
    var list = SLOTS[loc];
    return [
      { childKey: 'avery', slotId: list[Math.min(2, list.length - 1)].id },
      { childKey: 'jordan', slotId: list[0].id },
    ];
  }

  // The public camp-registration wizard. Steps: weeks → campers → cart → waivers →
  // checkout (gated preview, no charge) → done (calendar + emailed-receipt summary).
  function freshCamp() {
    return {
      step: 'weeks',
      weeks: [],                 // selected camp-week eventIds
      kids: [                    // sample campers to start; visitor edits/adds/removes
        { id: 'k1', name: 'Avery Sample', age: 7 },
        { id: 'k2', name: 'Jordan Sample', age: 10 },
      ],
      waivers: {},               // kidId -> { name, agree }
      contact: { name: 'Sam Sample', email: 'sample@example.com' },
      submitting: false,
      error: '',
      reg: null,                 // register result (regKey, totals, waiversNeeded)
      done: null,                // confirmation payload (receipt, calendar, mode)
    };
  }

  var kidSeq = 2;

  function freshAfter() {
    return {
      school: 0,
      enrolled: [{ childKey: 'avery', days: [1, 2, 3, 4, 5] }],
      added: [{ childKey: 'jordan', days: [1, 2, 3, 4, 5] }],
      contacts: [
        { id: 'sam', name: 'Sam Sample', relation: 'Parent', note: 'Any open day' },
        { id: 'alex', name: 'Alex Sample', relation: 'Grandparent', note: 'Tuesday and Thursday' },
      ],
      note: 'Sample note: early pickup on the first Friday.',
      draftName: '',
      draftRelation: 'Parent',
      draftNote: '',
    };
  }

  function flowFromHash() {
    var hash = String(location.hash || '').replace(/^#/, '');
    if (hash === 'camp' || hash === 'summer' || hash === 'summer-camp') return 'camp';
    if (hash === 'afterschool' || hash === 'after-school' || hash === 'family') return 'afterschool';
    if (hash === 'party' || hash === 'parties' || hash === 'birthday' || hash === 'birthdays') return 'party';
    return 'academy';
  }

  function boot() {
    var params = new URLSearchParams(location.search);
    state.loc = params.get('loc') === 'goninjaV' ? 'goninjaV' : 'goninjaW';
    state.flow = flowFromHash();
    state.academy = freshAcademy(state.loc);
    state.camp = freshCamp();
    state.campWeeks = sampleCampWeeks(state.loc);
    state.campSource = 'sample';
    state.after = freshAfter();
    state.party = freshParty();
    partyCatalog = null;
    loadCampWeeks();
    loadPartyCatalog();
  }

  function rules() {
    try {
      var saved = HD.rulesFromStorage(localStorage.getItem(HD.STORAGE_KEY));
      if (saved) return saved;
    } catch (err) { /* sample defaults */ }
    return HD.defaultRules();
  }

  function quote(lines, enrolled) {
    return HD.quoteHousehold({ rules: rules(), lines: lines, enrolled: enrolled || [] });
  }

  function programForFlow() {
    if (state.flow === 'camp') return 'summer_camp';
    if (state.flow === 'afterschool') return 'afterschool';
    return 'ninja_8wk';
  }

  function summary(lines, enrolled) {
    var program = programForFlow();
    var result = lines.length || (enrolled && enrolled.length) ? quote(lines, enrolled) : null;
    var rule = HD.pickRule(rules(), state.loc, program);
    var rows = '';
    if (!result || !result.lines.length) {
      rows = '<p class="empty">Add a child to see the household total.</p>';
    } else {
      rows = result.lines.filter(function (line) { return !line.alreadyEnrolled; }).map(function (line) {
        return '<div class="line"><span>' + esc(line.label || childName(line.childKey)) + '</span><strong class="price">' + esc(money(line.listCents)) + '</strong></div>';
      }).join('') + result.children.map(function (child) {
        var bits = '';
        if (child.siblingDiscountCents) bits += '<div class="off"><span>' + esc(child.siblingLabel) + '</span><span>' + esc('−' + money(child.siblingDiscountCents)) + '</span></div>';
        if (child.multiWeekDiscountCents) bits += '<div class="off"><span>' + esc(child.multiWeekLabel) + '</span><span>' + esc('−' + money(child.multiWeekDiscountCents)) + '</span></div>';
        return bits;
      }).join('') +
        '<div class="total"><span>Due</span><strong>' + esc(money(result.dueCents)) + '</strong></div>' +
        '<p class="fine">List ' + esc(money(result.listCents)) + ' · Household savings ' + esc(money(result.discountCents)) + '</p>';
    }
    var title = state.flow === 'afterschool' ? 'Upcoming sample bill' : 'Household checkout';
    return '<aside class="summary" id="summary"><p class="kicker">Sample studio preview</p><h2>' + title + '</h2>' +
      '<p class="rule">' + esc(rule ? HD.describeRule(rule) : 'Add a discount rule to price this household.') + '</p>' +
      rows +
      '<p class="fine">No real charges. ' + esc(locName()) + '.</p>' +
      '<a href="staff.html#billing">Household discount settings</a></aside>';
  }

  function shell(stage, aside) {
    return '<header class="top"><img class="logo" src="../../images/goninja-logo-white.png" alt="Go Ninja">' +
      '<div class="locs" role="group" aria-label="Location">' + LOCS.map(function (loc) {
        var on = loc.id === state.loc;
        return '<button type="button" data-act="loc" data-id="' + loc.id + '" aria-pressed="' + on + '">' + esc(loc.name) + '</button>';
      }).join('') + '</div><span class="pill">Sample studio preview</span></header>' +
      '<nav class="flows" aria-label="Go Ninja flows">' +
      '<a href="#academy" data-act="flow" data-id="academy"' + (state.flow === 'academy' ? ' aria-current="page"' : '') + '>8-Week Academy</a>' +
      '<a href="#camp" data-act="flow" data-id="camp"' + (state.flow === 'camp' ? ' aria-current="page"' : '') + '>Summer Camp</a>' +
      '<a href="#afterschool" data-act="flow" data-id="afterschool"' + (state.flow === 'afterschool' ? ' aria-current="page"' : '') + '>Afterschool</a>' +
      '<a href="#party" data-act="flow" data-id="party"' + (state.flow === 'party' ? ' aria-current="page"' : '') + '>Birthday Parties</a>' +
      '</nav><div class="layout" data-flow="' + state.flow + '"><div class="stage">' + stage + '</div>' + aside + '</div>';
  }

  function academyLines() {
    return state.academy.map(function (row) {
      var slot = slotById(row.slotId);
      if (!slot) return null;
      return {
        lineId: 'ac-' + row.childKey,
        childKey: row.childKey,
        label: childName(row.childKey) + ' · ' + slot.name + ' · ' + slot.day + ' ' + slot.time,
        program: 'ninja_8wk',
        locationId: state.loc,
        unitPriceCents: academyCents(slot.track),
      };
    }).filter(Boolean);
  }

  function renderAcademy() {
    var visible = slots().filter(function (slot) { return state.track === 'all' || slot.track === state.track; });
    var counts = {};
    state.academy.forEach(function (row) { counts[row.slotId] = (counts[row.slotId] || 0) + 1; });
    var cards = visible.map(function (slot) {
      var left = Math.max(0, slot.spots - (counts[slot.id] || 0));
      return '<article class="slot' + ((counts[slot.id] || 0) ? ' on' : '') + '"><strong>' + esc(slot.name) + '</strong>' +
        '<span class="meta">' + esc(slot.ages) + ' · ' + esc(slot.day) + ' ' + esc(slot.time) + '</span>' +
        '<span class="meta">Sample ' + esc(money(academyCents(slot.track))) + ' · per 8-week session</span>' +
        '<span class="spot">' + left + ' spots left</span>' +
        '<button type="button" class="add" data-act="add-slot" data-id="' + esc(slot.id) + '">Add a child here</button></article>';
    }).join('');
    var people = state.academy.map(function (row) {
      var options = slots().map(function (slot) {
        return '<option value="' + esc(slot.id) + '"' + (slot.id === row.slotId ? ' selected' : '') + '>' + esc(slot.name + ' · ' + slot.day + ' ' + slot.time) + '</option>';
      }).join('');
      return '<div class="person"><div class="row"><strong>' + esc(childName(row.childKey)) + '</strong>' +
        '<button type="button" class="textbtn" data-act="remove-academy" data-id="' + esc(row.childKey) + '">Remove</button></div>' +
        '<label>Class time<select data-act="academy-slot" data-id="' + esc(row.childKey) + '">' + options + '</select></label></div>';
    }).join('');
    var stage = '<section class="hero"><img class="mark" src="../../images/goninja-logo.png" alt="Go Ninja"><p class="kicker">' + esc(locName()) + '</p>' +
      '<h1>Ninja Movement Academy</h1><p class="lede">Eight weeks for Little Ninjas, Junior Ninjas, and Obstacle Ninjas. Add every child in the household to one checkout.</p>' +
      '<p class="dates">January 11 – March 5, 2027</p></section>' +
      '<p class="sibling-note">👨‍👩‍👧 Siblings save automatically — add every child in the household to one checkout.</p>' +
      '<div class="chips" role="group" aria-label="Age track">' + TRACKS.map(function (track) {
        return '<button type="button" class="chip" data-act="track" data-id="' + track.id + '" aria-pressed="' + (state.track === track.id) + '">' + esc(track.name) + '</button>';
      }).join('') + '</div><div class="slots" style="margin-top:8px">' + cards + '</div>' +
      '<div class="section"><h2>Household</h2>' + people +
      '<button type="button" class="btn" data-act="add-academy">Add a sibling</button></div>';
    return shell(stage, summary(academyLines()));
  }

  // ---- Camp registration: data + API ------------------------------------

  // Sample bookable weeks for a location, shaped exactly like the backend's CampWeek
  // (GET /v1/public/camps/goninja). Used until a live worker answers, and whenever it
  // can't be reached — the static preview has no worker, so this is the usual path.
  function sampleCampWeeks(loc) {
    var base = Date.UTC(2027, 5, 14); // Mon Jun 14, 2027
    var caps = CAMP_SPOTS[loc] || CAMP_SPOTS.goninjaW;
    var school = LOCS.filter(function (row) { return row.id === loc; })[0];
    return WEEKS.map(function (w, i) {
      var start = new Date(base + i * 7 * 86400000);
      var end = new Date(start.getTime() + 4 * 86400000);
      var remaining = caps[i];
      var capacity = remaining + 8;
      return {
        eventId: loc + '-camp-' + w.id,
        locationId: loc,
        schoolName: school ? school.name : 'Go Ninja',
        brand: 'goninja',
        title: 'Week ' + w.n + ': ' + w.theme,
        startsOn: start.toISOString().slice(0, 10),
        endsOn: end.toISOString().slice(0, 10),
        priceCents: CAMP_WEEK_CENTS,
        priceLabel: money(CAMP_WEEK_CENTS),
        capacity: capacity,
        registered: capacity - remaining,
        remaining: remaining,
        full: remaining <= 0,
      };
    });
  }

  function campApi(path, opts) {
    return fetch(CAMP_API_BASE + path, opts).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      var type = res.headers.get('content-type') || '';
      return type.indexOf('text/calendar') >= 0 ? res.text() : res.json();
    });
  }

  // Try the live worker; on any failure keep the sample weeks already in place.
  function loadCampWeeks() {
    var loc = state.loc;
    state.campLoading = true;
    campApi('/v1/public/camps/goninja?loc=' + encodeURIComponent(loc)).then(function (data) {
      if (loc !== state.loc) return; // location changed while in flight
      var weeks = ((data && data.weeks) || []).filter(function (w) { return w && w.locationId === loc; });
      if (weeks.length) {
        state.campWeeks = weeks;
        state.campSource = 'live';
        // Drop any selected weeks that don't exist in the live list.
        state.camp.weeks = state.camp.weeks.filter(function (id) { return campWeekById(id); });
      }
      state.campLoading = false;
      if (state.flow === 'camp') render();
    }).catch(function () {
      if (loc !== state.loc) return;
      state.campLoading = false;
      if (state.flow === 'camp') render();
    });
  }

  function campWeekById(id) {
    return state.campWeeks.filter(function (w) { return w.eventId === id; })[0] || null;
  }

  function selectedCampWeeks() {
    return state.campWeeks.filter(function (w) { return state.camp.weeks.indexOf(w.eventId) >= 0; });
  }

  function campKidById(id) {
    return state.camp.kids.filter(function (k) { return k.id === id; })[0] || null;
  }

  function validKids() {
    return state.camp.kids.filter(function (k) { return String(k.name || '').trim().length >= 2; });
  }

  // One line item per (child, week). Mirrors the backend's priceCart — no discount.
  function campLineItems() {
    var lines = [];
    selectedCampWeeks().forEach(function (week) {
      validKids().forEach(function (kid) {
        lines.push({
          eventId: week.eventId,
          childId: kid.id,
          childName: kid.name.trim(),
          weekTitle: week.title,
          startsOn: week.startsOn,
          endsOn: week.endsOn,
          schoolName: week.schoolName,
          priceCents: week.priceCents,
        });
      });
    });
    return lines;
  }

  function campTotalCents() {
    return campLineItems().reduce(function (sum, line) { return sum + line.priceCents; }, 0);
  }

  function waiverState(kidId) {
    return state.camp.waivers[kidId] || { name: '', agree: false };
  }

  function waiverSigned(kid) {
    var w = waiverState(kid.id);
    return !!w.agree && String(w.name || '').trim().length >= 2;
  }

  function allWaiversSigned() {
    return validKids().every(waiverSigned);
  }

  function emailOk(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
  }

  // ---- Camp registration: calendar + receipt (client-built preview) ------

  function icsDate(day) {
    return String(day || '').replace(/-/g, '');
  }

  // One VEVENT per booked week (not per child), mirroring registrationCalendar.
  function campCalendar() {
    var lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Go Ninja//Camp registration preview//EN'];
    var invoice = (state.camp.reg && state.camp.reg.regKey) || 'camp_preview';
    selectedCampWeeks().forEach(function (week) {
      var d = icsDate(week.startsOn);
      var e = icsDate(week.endsOn || week.startsOn);
      lines.push(
        'BEGIN:VEVENT',
        'UID:' + invoice + '-' + week.eventId + '@goninja.net',
        'DTSTART:' + d + 'T090000',
        'DTEND:' + e + 'T170000',
        'SUMMARY:' + week.title,
        'LOCATION:' + week.schoolName,
        'DESCRIPTION:Preview registration. Nothing was charged.',
        'END:VEVENT'
      );
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  function calendarHref() {
    return 'data:text/calendar;charset=utf-8,' + encodeURIComponent(campCalendar());
  }

  // ---- Camp registration: submit (preview / no-charge) -------------------

  function submitCampRegistration() {
    if (state.camp.submitting) return;
    state.camp.error = '';
    if (!campLineItems().length) { state.camp.error = 'Add at least one week and one camper.'; render(); return; }
    if (!allWaiversSigned()) { state.camp.error = 'Each camper needs a signed waiver.'; render(); return; }
    if (!emailOk(state.camp.contact.email) || String(state.camp.contact.name || '').trim().length < 2) {
      state.camp.error = 'Add your name and a valid email for the receipt.';
      render();
      return;
    }
    state.camp.submitting = true;
    render();

    var body = {
      weeks: state.camp.weeks.slice(),
      children: validKids().map(function (k) {
        return { name: k.name.trim(), age: k.age == null || k.age === '' ? null : Number(k.age) };
      }),
      contact: { name: state.camp.contact.name.trim(), email: state.camp.contact.email.trim() },
      clientKey: 'preview-' + Date.now().toString(36),
    };

    // Try the real endpoints: POST /register then the GATED POST /complete. On any
    // failure (the static preview has no worker) fall back to a client-built preview.
    campApi('/v1/public/camps/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (data) {
      var reg = (data && data.registration) || null;
      state.camp.reg = reg;
      var regKey = reg && reg.regKey;
      if (!regKey) throw new Error('no reg key');
      return campApi('/v1/public/camps/register/' + encodeURIComponent(regKey) + '/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
    }).then(function (complete) {
      finishCamp(complete && complete.disabled ? 'gated' : 'live', complete || null);
    }).catch(function () {
      finishCamp('sample', null);
    });
  }

  function finishCamp(mode, complete) {
    state.camp.submitting = false;
    state.camp.done = {
      mode: mode,                    // 'live' | 'gated' | 'sample'
      completion: complete,
      lines: campLineItems(),
      totalCents: campTotalCents(),
      weeks: selectedCampWeeks(),
      kids: validKids().slice(),
      contact: {
        name: state.camp.contact.name.trim(),
        email: state.camp.contact.email.trim(),
      },
      calendar: campCalendar(),
      invoiceNumber: (state.camp.reg && state.camp.reg.regKey) || 'camp_preview',
    };
    state.camp.step = 'done';
    render();
  }

  // ---- Camp registration: render ----------------------------------------

  var CAMP_STEPS = [
    { id: 'weeks', label: 'Weeks' },
    { id: 'campers', label: 'Campers' },
    { id: 'cart', label: 'Cart' },
    { id: 'waivers', label: 'Waivers' },
    { id: 'checkout', label: 'Checkout' },
  ];

  function campStepIndex() {
    if (state.camp.step === 'done') return CAMP_STEPS.length;
    for (var i = 0; i < CAMP_STEPS.length; i++) if (CAMP_STEPS[i].id === state.camp.step) return i;
    return 0;
  }

  function campStepper() {
    var current = campStepIndex();
    return '<ol class="stepper" aria-label="Registration steps">' + CAMP_STEPS.map(function (s, i) {
      var cls = i < current ? 'done' : i === current ? 'now' : '';
      return '<li class="' + cls + '"><span class="dot">' + (i < current ? '✓' : (i + 1)) + '</span>' + esc(s.label) + '</li>';
    }).join('') + '</ol>';
  }

  function campWeeksStep() {
    var cards = state.campWeeks.map(function (week) {
      var on = state.camp.weeks.indexOf(week.eventId) >= 0;
      var spot = week.full
        ? '<span class="spot full">Full</span>'
        : '<span class="spot">' + (week.remaining == null ? 'Open' : week.remaining + ' spots left') + '</span>';
      return '<button type="button" class="week' + (on ? ' on' : '') + (week.full ? ' is-full' : '') + '" data-act="camp-week" data-id="' + esc(week.eventId) + '" aria-pressed="' + on + '"' + (week.full ? ' disabled' : '') + '>' +
        '<span class="meta">' + esc(campDates(week)) + '</span>' +
        '<strong>' + esc(week.title) + '</strong>' +
        '<span class="meta">' + esc(week.priceLabel) + ' · per camper</span>' +
        spot +
        '<span class="pickmark" aria-hidden="true">' + (on ? '✓ Added' : '+ Add week') + '</span></button>';
    }).join('');
    return '<div class="section"><h2>Pick your weeks</h2>' +
      '<p class="meta">Choose one week or as many as you like. ' + esc(campSourceNote()) + '</p>' +
      '<div class="weeks" style="margin-top:8px">' + cards + '</div></div>';
  }

  function campDates(week) {
    // Fall back to the sample display label for live rows without a tidy range.
    if (week.startsOn && week.endsOn) {
      return fmtDay(week.startsOn) + ' – ' + fmtDay(week.endsOn);
    }
    return fmtDay(week.startsOn || '');
  }

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function fmtDay(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return String(iso || '');
    return MONTHS[Number(m[2]) - 1] + ' ' + Number(m[3]);
  }

  function campCampersStep() {
    var kids = state.camp.kids.map(function (kid) {
      return '<div class="person"><div class="row"><strong>Camper</strong>' +
        (state.camp.kids.length > 1 ? '<button type="button" class="textbtn" data-act="camp-remove-kid" data-id="' + esc(kid.id) + '">Remove</button>' : '') + '</div>' +
        '<label>Full name<input data-act="camp-kid-name" data-id="' + esc(kid.id) + '" maxlength="60" autocomplete="off" value="' + esc(kid.name) + '" placeholder="Camper name"></label>' +
        '<label>Age (optional)<input data-act="camp-kid-age" data-id="' + esc(kid.id) + '" inputmode="numeric" maxlength="2" autocomplete="off" value="' + esc(kid.age == null ? '' : kid.age) + '" placeholder="e.g. 8"></label></div>';
    }).join('');
    return '<div class="section"><h2>Add your campers</h2>' +
      '<p class="meta">Add every child you\'re registering — they\'ll share one cart and checkout.</p>' +
      kids +
      '<button type="button" class="btn ghost" data-act="camp-add-kid">+ Add another camper</button></div>';
  }

  function campCartStep() {
    var lines = campLineItems();
    var rows = lines.map(function (line) {
      return '<div class="line"><span>' + esc(line.childName) + ' · ' + esc(line.weekTitle) + '</span>' +
        '<strong class="price">' + esc(money(line.priceCents)) + '</strong></div>';
    }).join('');
    var body = rows
      ? rows + '<div class="total"><span>Total</span><strong>' + esc(money(campTotalCents())) + '</strong></div>' +
        '<p class="fine">' + lines.length + ' line items · ' + selectedCampWeeks().length + ' weeks × ' + validKids().length + ' campers. No automatic discount, no charge.</p>'
      : '<p class="empty">Go back and pick at least one week and one camper.</p>';
    return '<div class="section"><h2>Your cart</h2>' +
      '<p class="meta">One line per camper, per week.</p>' +
      '<div class="cart-lines">' + body + '</div></div>';
  }

  function campWaiversStep() {
    var kids = validKids();
    var cards = kids.map(function (kid) {
      var w = waiverState(kid.id);
      var done = waiverSigned(kid);
      return '<div class="person waiver' + (done ? ' signed' : '') + '"><div class="row"><strong>' + esc(kid.name.trim()) + '</strong>' +
        (done ? '<span class="badge ok">Signed</span>' : '<span class="badge">Needed</span>') + '</div>' +
        '<p class="meta">Go Ninja Camp Waiver &amp; Release of Liability. Sample text for preview — read and type the parent/guardian name to agree.</p>' +
        '<label class="agree"><input type="checkbox" data-act="camp-waiver-agree" data-id="' + esc(kid.id) + '"' + (w.agree ? ' checked' : '') + '> I have read and agree to the waiver for this camper.</label>' +
        '<label>Parent / guardian signature (type full name)<input data-act="camp-waiver-name" data-id="' + esc(kid.id) + '" maxlength="60" autocomplete="off" value="' + esc(w.name) + '" placeholder="Full name"></label></div>';
    }).join('');
    return '<div class="section"><h2>Sign a waiver per camper</h2>' +
      '<p class="meta">A signed waiver is required for each child before checkout.</p>' +
      (cards || '<p class="empty">Add a camper first.</p>') + '</div>';
  }

  function campCheckoutStep() {
    var c = state.camp.contact;
    return '<div class="section"><h2>Checkout</h2>' +
      '<p class="meta">Where should the receipt go? This is a preview — <strong>nothing is charged</strong>.</p>' +
      '<label>Your name<input data-act="camp-contact-name" maxlength="60" autocomplete="off" value="' + esc(c.name) + '" placeholder="Parent / guardian name"></label>' +
      '<label>Email for receipt<input data-act="camp-contact-email" type="email" maxlength="80" autocomplete="off" value="' + esc(c.email) + '" placeholder="you@example.com"></label>' +
      '<div class="preview-pay"><strong>Payment</strong>' +
      '<p class="meta">Card payment is disabled in this preview. Completing records a preview registration only — no card is collected and no money moves.</p></div>' +
      (state.camp.error ? '<p class="error">' + esc(state.camp.error) + '</p>' : '') +
      '</div>';
  }

  function campDoneStep() {
    var done = state.camp.done;
    var modeNote = done.mode === 'live'
      ? 'Registration confirmed in the worker as a preview intent — no charge.'
      : done.mode === 'gated'
        ? 'Checkout is gated off on the backend, so this is a local preview confirmation — nothing was recorded or charged.'
        : 'Previewed on sample data (no worker reachable) — nothing was recorded or charged.';
    var receipt = done.lines.map(function (line) {
      return '<div class="line"><span>' + esc(line.childName) + ' · ' + esc(line.weekTitle) + '</span>' +
        '<strong class="price">' + esc(money(line.priceCents)) + '</strong></div>';
    }).join('');
    var weeksList = done.weeks.map(function (w) {
      return '<li>' + esc(w.title) + ' <span class="meta">(' + esc(campDates(w)) + ')</span></li>';
    }).join('');
    return '<div class="section confirm">' +
      '<div class="confirm-head"><span class="confirm-check" aria-hidden="true">✓</span>' +
      '<div><h2>You\'re registered — preview</h2><p class="meta">' + esc(modeNote) + '</p></div></div>' +
      '<div class="panel"><div class="row"><strong>Add to your calendar</strong></div>' +
      '<p class="meta">One event per booked week.</p>' +
      '<ul class="weeks-list">' + weeksList + '</ul>' +
      '<a class="btn" href="' + calendarHref() + '" download="goninja-camp.ics">⬇ Add to calendar (.ics)</a></div>' +
      '<div class="panel"><div class="row"><strong>Receipt</strong><span class="badge">Emailed to ' + esc(done.contact.email) + '</span></div>' +
      '<p class="fine">Invoice ' + esc(done.invoiceNumber) + ' · ' + esc(done.contact.name) + '</p>' +
      receipt +
      '<div class="total"><span>Total</span><strong>' + esc(money(done.totalCents)) + '</strong></div>' +
      '<p class="fine">This is a preview receipt summary. No charge was made.</p></div>' +
      '<button type="button" class="btn ghost" data-act="camp-start-over">Start another registration</button></div>';
  }

  function campSourceNote() {
    if (state.campLoading && state.campSource === 'sample') return 'Loading live weeks…';
    return state.campSource === 'live' ? 'Live camp weeks.' : 'Sample camp weeks (preview).';
  }

  // The right-hand sticky cart, shown on every step before confirmation.
  function campAside() {
    var lines = campLineItems();
    var rows = lines.length
      ? lines.map(function (line) {
          return '<div class="line"><span>' + esc(line.childName) + ' · ' + esc(line.weekTitle) + '</span>' +
            '<strong class="price">' + esc(money(line.priceCents)) + '</strong></div>';
        }).join('') +
        '<div class="total"><span>Total</span><strong>' + esc(money(campTotalCents())) + '</strong></div>'
      : '<p class="empty">Pick weeks and add campers to build your cart.</p>';
    return '<aside class="summary" id="summary"><p class="kicker">Sample studio preview</p><h2>Your cart</h2>' +
      '<p class="rule">' + selectedCampWeeks().length + ' weeks · ' + validKids().length + ' campers</p>' +
      rows +
      '<p class="fine">No real charges. ' + esc(locName()) + '.</p></aside>';
  }

  function campCanContinue() {
    var step = state.camp.step;
    if (step === 'weeks') return state.camp.weeks.length > 0;
    if (step === 'campers') return validKids().length > 0;
    if (step === 'cart') return campLineItems().length > 0;
    if (step === 'waivers') return allWaiversSigned();
    return true;
  }

  function campNav() {
    var step = state.camp.step;
    var idx = campStepIndex();
    var back = idx > 0
      ? '<button type="button" class="btn ghost" data-act="camp-back">Back</button>'
      : '<span></span>';
    var next;
    if (step === 'checkout') {
      next = '<button type="button" class="btn" data-act="camp-complete"' + (state.camp.submitting ? ' disabled' : '') + '>' +
        (state.camp.submitting ? 'Completing…' : 'Complete registration (preview)') + '</button>';
    } else {
      next = '<button type="button" class="btn" data-act="camp-next">Continue</button>';
    }
    return (state.camp.error && step !== 'checkout' ? '<p class="error">' + esc(state.camp.error) + '</p>' : '') +
      '<div class="camp-nav">' + back + next + '</div>';
  }

  function renderCamp() {
    var hero = '<section class="hero"><p class="kicker">' + esc(locName()) + ' · Summer 2027</p><h1>Summer Camp registration</h1>' +
      '<p class="lede">Pick your weeks, add every camper, sign a waiver each, and check out once. Preview only — nothing is charged.</p></section>';

    if (state.camp.step === 'done') {
      return shell(hero + campDoneStep(), '');
    }

    var body;
    switch (state.camp.step) {
      case 'campers': body = campCampersStep(); break;
      case 'cart': body = campCartStep(); break;
      case 'waivers': body = campWaiversStep(); break;
      case 'checkout': body = campCheckoutStep(); break;
      default: body = campWeeksStep();
    }
    var stage = hero + campStepper() + body + campNav();
    return shell(stage, campAside());
  }

  function campGoToStep(id) {
    state.camp.step = id;
    state.camp.error = '';
    render();
  }

  var CAMP_BLOCKED = {
    weeks: 'Pick at least one camp week.',
    campers: 'Add at least one camper with a name.',
    cart: 'Pick at least one week and one camper.',
    waivers: 'Each camper needs a checked box and a typed signature.',
  };

  function campNextStep() {
    var order = CAMP_STEPS.map(function (s) { return s.id; });
    var i = order.indexOf(state.camp.step);
    if (i < 0 || i >= order.length - 1) return;
    if (!campCanContinue()) {
      state.camp.error = CAMP_BLOCKED[state.camp.step] || 'Finish this step to continue.';
      render();
      return;
    }
    campGoToStep(order[i + 1]);
  }

  function campBackStep() {
    var order = CAMP_STEPS.map(function (s) { return s.id; });
    var i = order.indexOf(state.camp.step);
    if (i > 0) campGoToStep(order[i - 1]);
  }

  // ====================================================================
  // Birthday-party booking: the public page goninja.net / letsgoninja.com
  // link to. Reserve a party (slot + package), add the birthday child +
  // guest count, bolt on add-ons (laser tag, gaga ball, headbands for the
  // whole guest list — priced per guest), sign a host waiver, and reach a
  // PREVIEW / no-charge checkout. Mirrors the parties.ts backend
  // (GET /v1/public/party-booking/options, POST …/book, gated …/complete).
  // The static preview has no worker, so it falls back to sample data —
  // nothing is recorded or charged either way.
  // ====================================================================

  var PARTY_DEFAULT_GUESTS = 12;

  function freshParty() {
    return {
      step: 'when',          // when → details → addons → waiver → checkout → done
      slotId: '',
      packageId: '',
      guestCount: PARTY_DEFAULT_GUESTS,
      child: { name: 'Robin Sample', age: 7 },
      host: { name: 'Sam Sample', email: 'sample@example.com' },
      addons: [],            // selected add-on codes
      waiver: { name: 'Sam Sample', agree: false },
      submitting: false,
      error: '',
      booking: null,         // start result (bookingKey, quote…)
      done: null,            // confirmation payload
    };
  }

  // Sample catalog shaped exactly like the backend PartyBookingCatalog. Used until a
  // live worker answers, and whenever it can't be reached (the usual preview path).
  function samplePartyCatalog(loc) {
    var school = LOCS.filter(function (row) { return row.id === loc; })[0];
    var clock = [
      ['2027-05-14', '18:15'],
      ['2027-05-15', '10:45'],
      ['2027-05-15', '13:00'],
      ['2027-05-15', '15:15'],
      ['2027-05-16', '10:45'],
      ['2027-05-16', '13:00'],
      ['2027-05-16', '15:15'],
    ];
    var slots = clock.map(function (row, i) {
      return {
        slotId: loc + '-slot-' + row[0] + '-' + i,
        locationId: loc,
        date: row[0],
        time: row[1],
        when: partyWhen(row[0], row[1]) + ' · 105 min',
        startsAt: row[0] + 'T' + row[1] + ':00-05',
        endsAt: row[0] + 'T' + row[1] + ':00-05',
      };
    });
    return {
      locationId: loc,
      schoolName: school ? school.name : 'Go Ninja',
      brand: 'goninja',
      slots: slots,
      packages: [
        { packageId: loc + '-pkg-ninja', name: 'Ninja Party', durationMin: 105, priceCents: loc === 'goninjaV' ? 27900 : 29900, priceLabel: money(loc === 'goninjaV' ? 27900 : 29900), depositCents: 0, guestCapacity: 25 },
        { packageId: loc + '-pkg-plus', name: 'Ninja Party Plus', durationMin: 120, priceCents: 39900, priceLabel: money(39900), depositCents: 10000, guestCapacity: 20 },
        { packageId: loc + '-pkg-ult', name: 'Ultimate Ninja Party', durationMin: 120, priceCents: 49900, priceLabel: money(49900), depositCents: 12500, guestCapacity: 25 },
      ],
      addons: [
        { addonId: loc + '-add-laser', code: 'laser_tag', name: 'Laser Tag Arena', description: 'A 30-minute laser tag battle in the arena.', priceCents: 12000, priceLabel: money(12000), perGuest: false },
        { addonId: loc + '-add-gaga', code: 'gaga_ball', name: 'Gaga Ball Pit', description: 'Open the gaga ball pit for a tournament.', priceCents: 7500, priceLabel: money(7500), perGuest: false },
        { addonId: loc + '-add-pizza', code: 'pizza_party', name: 'Pizza Party', description: 'Pizza spread set up in the party room.', priceCents: 6000, priceLabel: money(6000), perGuest: false },
        { addonId: loc + '-add-time', code: 'extra_time', name: 'Extra 30 Minutes', description: 'Add 30 minutes to the party room.', priceCents: 5000, priceLabel: money(5000), perGuest: false },
        { addonId: loc + '-add-bands', code: 'headbands', name: 'Ninja Headbands for the Guest List', description: 'A Go Ninja headband for every guest.', priceCents: 600, priceLabel: money(600) + ' / guest', perGuest: true },
        { addonId: loc + '-add-goody', code: 'goody_bags', name: 'Goody Bags', description: 'A take-home goody bag for every guest.', priceCents: 800, priceLabel: money(800) + ' / guest', perGuest: true },
      ],
    };
  }

  function partyWhen(date, time) {
    var bits = String(time || '00:00').split(':');
    var h = Number(bits[0]);
    var hour = h % 12 || 12;
    var ampm = h >= 12 ? 'PM' : 'AM';
    return fmtDay(date) + ' · ' + hour + ':' + bits[1] + ' ' + ampm;
  }

  var partyCatalog = null;
  var partyCatalogSource = 'sample';
  var partyCatalogLoading = false;

  function loadPartyCatalog() {
    var loc = state.loc;
    partyCatalogLoading = true;
    campApi('/v1/public/party-booking/options?locationId=' + encodeURIComponent(loc)).then(function (data) {
      if (loc !== state.loc) return;
      var cat = data && data.catalog;
      if (cat && cat.packages && cat.slots && cat.addons && (cat.packages.length || cat.slots.length)) {
        partyCatalog = cat;
        partyCatalogSource = 'live';
        // Drop selections that no longer exist in the live catalog.
        if (!partyPackageById(state.party.packageId)) state.party.packageId = '';
        if (!partySlotById(state.party.slotId)) state.party.slotId = '';
        state.party.addons = state.party.addons.filter(function (code) { return partyAddonByKey(code); });
      }
      partyCatalogLoading = false;
      if (state.flow === 'party') render();
    }).catch(function () {
      if (loc !== state.loc) return;
      partyCatalogLoading = false;
      if (state.flow === 'party') render();
    });
  }

  function partyCat() {
    if (!partyCatalog || partyCatalog.locationId !== state.loc) {
      partyCatalog = samplePartyCatalog(state.loc);
      partyCatalogSource = 'sample';
    }
    return partyCatalog;
  }

  function partyPackageById(id) {
    return partyCat().packages.filter(function (p) { return p.packageId === id; })[0] || null;
  }
  function partySlotById(id) {
    return partyCat().slots.filter(function (s) { return s.slotId === id; })[0] || null;
  }
  function partyAddonByKey(key) {
    return partyCat().addons.filter(function (a) { return a.code === key || a.addonId === key; })[0] || null;
  }

  function partyGuestCount() {
    var n = Math.round(Number(state.party.guestCount));
    if (!isFinite(n) || n < 1) return 1;
    return Math.min(60, n);
  }

  // Pure pricing: package + add-ons, per-guest add-on scales with the guest count.
  function partyPricedAddons() {
    var guests = partyGuestCount();
    return state.party.addons.map(function (code) {
      var addon = partyAddonByKey(code);
      if (!addon) return null;
      var quantity = addon.perGuest ? guests : 1;
      return {
        code: addon.code,
        name: addon.name,
        perGuest: addon.perGuest,
        unitPriceCents: addon.priceCents,
        quantity: quantity,
        lineCents: addon.priceCents * quantity,
      };
    }).filter(Boolean);
  }

  function partyAddonsCents() {
    return partyPricedAddons().reduce(function (sum, row) { return sum + row.lineCents; }, 0);
  }
  function partyPackageCents() {
    var pkg = partyPackageById(state.party.packageId);
    return pkg ? pkg.priceCents : 0;
  }
  function partyTotalCents() {
    return partyPackageCents() + partyAddonsCents();
  }

  function partyChildNameOk() {
    return String(state.party.child.name || '').trim().split(/\s+/).length >= 2;
  }
  function partyHostOk() {
    return String(state.party.host.name || '').trim().length >= 2 && emailOk(state.party.host.email);
  }
  function partyWaiverSigned() {
    return !!state.party.waiver.agree && String(state.party.waiver.name || '').trim().length >= 2;
  }

  var PARTY_STEPS = [
    { id: 'when', label: 'Date & package' },
    { id: 'details', label: 'Party details' },
    { id: 'addons', label: 'Add-ons' },
    { id: 'waiver', label: 'Waiver' },
    { id: 'checkout', label: 'Checkout' },
  ];

  function partyStepIndex() {
    if (state.party.step === 'done') return PARTY_STEPS.length;
    for (var i = 0; i < PARTY_STEPS.length; i++) if (PARTY_STEPS[i].id === state.party.step) return i;
    return 0;
  }

  function partyStepper() {
    var current = partyStepIndex();
    return '<ol class="stepper" aria-label="Booking steps">' + PARTY_STEPS.map(function (s, i) {
      var cls = i < current ? 'done' : i === current ? 'now' : '';
      return '<li class="' + cls + '"><span class="dot">' + (i < current ? '✓' : (i + 1)) + '</span>' + esc(s.label) + '</li>';
    }).join('') + '</ol>';
  }

  function partySourceNote() {
    if (partyCatalogLoading && partyCatalogSource === 'sample') return 'Loading live availability…';
    return partyCatalogSource === 'live' ? 'Live availability.' : 'Sample availability (preview).';
  }

  function partyWhenStep() {
    var cat = partyCat();
    var slotCards = cat.slots.map(function (slot) {
      var on = state.party.slotId === slot.slotId;
      return '<button type="button" class="week' + (on ? ' on' : '') + '" data-act="party-slot" data-id="' + esc(slot.slotId) + '" aria-pressed="' + on + '">' +
        '<span class="meta">' + esc(fmtDay(slot.date)) + '</span>' +
        '<strong>' + esc(slot.when.split(' · ')[1] || slot.time) + '</strong>' +
        '<span class="meta">2-hour reservation</span>' +
        '<span class="pickmark" aria-hidden="true">' + (on ? '✓ Picked' : '+ Pick time') + '</span></button>';
    }).join('');
    var pkgCards = cat.packages.map(function (pkg) {
      var on = state.party.packageId === pkg.packageId;
      return '<button type="button" class="slot party-pkg' + (on ? ' on' : '') + '" data-act="party-package" data-id="' + esc(pkg.packageId) + '" aria-pressed="' + on + '">' +
        '<strong>' + esc(pkg.name) + '</strong>' +
        '<span class="meta">' + esc(pkg.priceLabel) + ' · up to ' + (pkg.guestCapacity == null ? 'any' : esc(pkg.guestCapacity)) + ' guests</span>' +
        '<span class="meta">' + esc(pkg.durationMin) + ' min</span>' +
        '<span class="pickmark" aria-hidden="true">' + (on ? '✓ Selected' : 'Select') + '</span></button>';
    }).join('');
    return '<div class="section"><h2>Pick a date &amp; time</h2>' +
      '<p class="meta">' + esc(partySourceNote()) + '</p>' +
      '<div class="weeks" style="margin-top:8px">' + slotCards + '</div></div>' +
      '<div class="section"><h2>Choose a party package</h2>' +
      '<div class="slots" style="margin-top:8px">' + pkgCards + '</div></div>';
  }

  function partyDetailsStep() {
    var p = state.party;
    return '<div class="section"><h2>Birthday child</h2>' +
      '<label>Child\'s full name<input data-act="party-child-name" maxlength="40" autocomplete="off" value="' + esc(p.child.name) + '" placeholder="First and last name"></label>' +
      '<label>Age<input data-act="party-child-age" inputmode="numeric" maxlength="2" autocomplete="off" value="' + esc(p.child.age == null ? '' : p.child.age) + '" placeholder="e.g. 7"></label>' +
      '<label>How many guests?<input data-act="party-guests" inputmode="numeric" maxlength="2" autocomplete="off" value="' + esc(p.guestCount) + '" placeholder="e.g. 12"></label>' +
      '<p class="meta">Guest count sets the total for per-guest add-ons like headbands.</p></div>' +
      '<div class="section"><h2>Who should we contact?</h2>' +
      '<label>Your name<input data-act="party-host-name" maxlength="40" autocomplete="off" value="' + esc(p.host.name) + '" placeholder="Parent / guardian name"></label>' +
      '<label>Email for the confirmation<input data-act="party-host-email" type="email" maxlength="80" autocomplete="off" value="' + esc(p.host.email) + '" placeholder="you@example.com"></label></div>';
  }

  function partyAddonsStep() {
    var guests = partyGuestCount();
    var cards = partyCat().addons.map(function (addon) {
      var on = state.party.addons.indexOf(addon.code) >= 0;
      var priceNote = addon.perGuest
        ? money(addon.priceCents) + ' / guest · ' + money(addon.priceCents * guests) + ' for ' + guests + ' guests'
        : money(addon.priceCents);
      return '<button type="button" class="addon' + (on ? ' on' : '') + '" data-act="party-addon" data-id="' + esc(addon.code) + '" aria-pressed="' + on + '">' +
        '<span class="addon-head"><strong>' + esc(addon.name) + '</strong><span class="pickmark">' + (on ? '✓ Added' : '+ Add') + '</span></span>' +
        '<span class="meta">' + esc(addon.description) + '</span>' +
        '<span class="addon-price">' + esc(priceNote) + '</span></button>';
    }).join('');
    return '<div class="section"><h2>Make it epic — add extras</h2>' +
      '<p class="meta">Optional. Per-guest add-ons use your guest count (' + guests + ').</p>' +
      '<div class="addons" style="margin-top:8px">' + cards + '</div></div>';
  }

  function partyWaiverStep() {
    var w = state.party.waiver;
    var done = partyWaiverSigned();
    return '<div class="section"><h2>Sign the party waiver</h2>' +
      '<div class="person waiver' + (done ? ' signed' : '') + '"><div class="row"><strong>Host waiver</strong>' +
      (done ? '<span class="badge ok">Signed</span>' : '<span class="badge">Needed</span>') + '</div>' +
      '<p class="meta">Go Ninja Birthday Party Waiver &amp; Release of Liability. Sample text for preview — read and type your name to agree on behalf of your party.</p>' +
      '<label class="agree"><input type="checkbox" data-act="party-waiver-agree"' + (w.agree ? ' checked' : '') + '> I have read and agree to the party waiver.</label>' +
      '<label>Parent / guardian signature (type full name)<input data-act="party-waiver-name" maxlength="60" autocomplete="off" value="' + esc(w.name) + '" placeholder="Full name"></label></div></div>';
  }

  function partyCheckoutStep() {
    return '<div class="section"><h2>Checkout</h2>' +
      '<p class="meta">Pay in full with the Authorize.net sandbox. No deposit. A tip is not collected on this step.</p>' +
      partyCartLines(true) +
      '<div class="preview-pay"><strong>Sandbox payment</strong>' +
      '<p class="meta">Accept.js keeps the card. This preview sends a sandbox token only.</p></div>' +
      (state.party.error ? '<p class="error">' + esc(state.party.error) + '</p>' : '') + '</div>';
  }

  function partyCartLines(withTotal) {
    var pkg = partyPackageById(state.party.packageId);
    var rows = '';
    if (pkg) rows += '<div class="line"><span>' + esc(pkg.name) + '</span><strong class="price">' + esc(money(pkg.priceCents)) + '</strong></div>';
    partyPricedAddons().forEach(function (row) {
      var label = row.perGuest ? row.name + ' (×' + row.quantity + ' guests)' : row.name;
      rows += '<div class="line"><span>' + esc(label) + '</span><strong class="price">' + esc(money(row.lineCents)) + '</strong></div>';
    });
    if (!rows) return '<p class="empty">Pick a package to start your cart.</p>';
    return '<div class="cart-lines">' + rows +
      (withTotal ? '<div class="total"><span>Total</span><strong>' + esc(money(partyTotalCents())) + '</strong></div>' +
        '<p class="fine">No automatic discount, no charge.</p>' : '') + '</div>';
  }

  function partyAside() {
    var slot = partySlotById(state.party.slotId);
    var pkg = partyPackageById(state.party.packageId);
    return '<aside class="summary" id="summary"><p class="kicker">Sample studio preview</p><h2>Your party</h2>' +
      '<p class="rule">' + (slot ? esc(slot.when) : 'Pick a date') + (pkg ? ' · ' + esc(pkg.name) : '') + '</p>' +
      partyCartLines(true) +
      '<p class="fine">No real charges. ' + esc(locName()) + '.</p></aside>';
  }

  function partyIcs() {
    var slot = partySlotById(state.party.slotId);
    var invoice = (state.party.booking && state.party.booking.bookingKey) || 'party_preview';
    var d = slot ? String(slot.date).replace(/-/g, '') : '';
    var t = slot ? String(slot.time).replace(':', '') : '1100';
    var endMin = Number(t.slice(0, 2)) * 60 + Number(t.slice(2)) + 120;
    var endH = String(Math.floor(endMin / 60)).padStart(2, '0');
    var endM = String(endMin % 60).padStart(2, '0');
    var child = String(state.party.child.name || 'Birthday child').trim();
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Go Ninja//Birthday party booking preview//EN',
      'BEGIN:VEVENT', 'UID:' + invoice + '@goninja.net',
      'DTSTART;TZID=America/Chicago:' + d + 'T' + t + '00',
      'DTEND;TZID=America/Chicago:' + d + 'T' + endH + endM + '00',
      'SUMMARY:' + child.replace(/[,;\\]/g, ' ') + ' birthday party',
      'LOCATION:' + partyCat().schoolName.replace(/[,;\\]/g, ' '),
      'DESCRIPTION:Preview booking. Nothing was charged.', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  }

  function partyIcsHref() {
    return 'data:text/calendar;charset=utf-8,' + encodeURIComponent(partyIcs());
  }

  function partyDoneStep() {
    var done = state.party.done;
    var modeNote = done.mode === 'live'
      ? 'Reservation confirmed in the worker as a preview intent — no charge.'
      : done.mode === 'gated'
        ? 'Checkout is gated off on the backend, so this is a local preview confirmation — nothing was recorded or charged.'
        : 'Previewed on sample data (no worker reachable) — nothing was recorded or charged.';
    var slot = partySlotById(state.party.slotId);
    var pkg = partyPackageById(state.party.packageId);
    var lines = '';
    if (pkg) lines += '<div class="line"><span>' + esc(pkg.name) + ' · ' + esc(done.child) + '</span><strong class="price">' + esc(money(pkg.priceCents)) + '</strong></div>';
    partyPricedAddons().forEach(function (row) {
      var label = row.perGuest ? row.name + ' (×' + row.quantity + ' guests)' : row.name;
      lines += '<div class="line"><span>' + esc(label) + '</span><strong class="price">' + esc(money(row.lineCents)) + '</strong></div>';
    });
    return '<div class="section confirm">' +
      '<div class="confirm-head"><span class="confirm-check" aria-hidden="true">✓</span>' +
      '<div><h2>Party reserved — preview</h2><p class="meta">' + esc(modeNote) + '</p></div></div>' +
      '<div class="panel"><div class="row"><strong>' + esc(done.child) + '\'s birthday party</strong></div>' +
      '<p class="meta">' + (slot ? esc(slot.when) : '') + ' · ' + esc(partyCat().schoolName) + ' · ' + done.guestCount + ' guests</p>' +
      '<a class="btn" href="' + partyIcsHref() + '" download="goninja-party.ics">⬇ Add to calendar (.ics)</a></div>' +
      '<div class="panel"><div class="row"><strong>Receipt</strong><span class="badge">Emailed to ' + esc(done.email) + '</span></div>' +
      '<p class="fine">Invoice ' + esc(done.invoiceNumber) + ' · ' + esc(done.host) + '</p>' +
      lines +
      '<div class="total"><span>Total</span><strong>' + esc(money(done.totalCents)) + '</strong></div>' +
      '<p>https://goninja.live/sample0515</p>' +
      '<p class="fine">Tipping is appreciated but never expected. You can tip your party host in cash on the day, or come back to this page after the party to add a gratuity.</p>' +
      '<p class="fine">Sandbox receipt. Nothing was sent.</p></div>' +
      '<button type="button" class="btn ghost" data-act="party-start-over">Book another party</button></div>';
  }

  var PARTY_BLOCKED = {
    when: 'Pick a date and a party package.',
    details: 'Add the birthday child\'s full name, a guest count, and your contact details.',
    addons: '',
    waiver: 'Check the box and type your name to sign the waiver.',
  };

  function partyCanContinue() {
    var step = state.party.step;
    if (step === 'when') return !!state.party.slotId && !!state.party.packageId;
    if (step === 'details') return partyChildNameOk() && partyGuestCount() >= 1 && partyHostOk();
    if (step === 'addons') return true;
    if (step === 'waiver') return partyWaiverSigned();
    return true;
  }

  function partyNav() {
    var step = state.party.step;
    var idx = partyStepIndex();
    var back = idx > 0 ? '<button type="button" class="btn ghost" data-act="party-back">Back</button>' : '<span></span>';
    var next;
    if (step === 'checkout') {
      next = '<button type="button" class="btn" data-act="party-complete"' + (state.party.submitting ? ' disabled' : '') + '>' +
        (state.party.submitting ? 'Reserving…' : 'Reserve party (preview)') + '</button>';
    } else {
      next = '<button type="button" class="btn" data-act="party-next">Continue</button>';
    }
    return (state.party.error && step !== 'checkout' ? '<p class="error">' + esc(state.party.error) + '</p>' : '') +
      '<div class="camp-nav">' + back + next + '</div>';
  }

  function renderParty() {
    var hero = '<section class="hero"><p class="kicker">' + esc(locName()) + '</p><h1>Book a birthday party</h1>' +
      '<p class="lede">Reserve a date, pick a package, add the fun extras, and sign the waiver. Preview only — nothing is charged.</p></section>';
    if (state.party.step === 'done') {
      return shell(hero + partyDoneStep(), '');
    }
    var body;
    switch (state.party.step) {
      case 'details': body = partyDetailsStep(); break;
      case 'addons': body = partyAddonsStep(); break;
      case 'waiver': body = partyWaiverStep(); break;
      case 'checkout': body = partyCheckoutStep(); break;
      default: body = partyWhenStep();
    }
    return shell(hero + partyStepper() + body + partyNav(), partyAside());
  }

  function partyGoToStep(id) { state.party.step = id; state.party.error = ''; render(); }

  function partyNextStep() {
    var order = PARTY_STEPS.map(function (s) { return s.id; });
    var i = order.indexOf(state.party.step);
    if (i < 0 || i >= order.length - 1) return;
    if (!partyCanContinue()) {
      state.party.error = PARTY_BLOCKED[state.party.step] || 'Finish this step to continue.';
      render();
      return;
    }
    partyGoToStep(order[i + 1]);
  }

  function partyBackStep() {
    var order = PARTY_STEPS.map(function (s) { return s.id; });
    var i = order.indexOf(state.party.step);
    if (i > 0) partyGoToStep(order[i - 1]);
  }

  function capturePartyInputs() {
    var map = {
      'party-child-name': function (v) { state.party.child.name = v; },
      'party-child-age': function (v) { var n = String(v).replace(/[^0-9]/g, ''); state.party.child.age = n === '' ? null : Number(n); },
      'party-guests': function (v) { var n = String(v).replace(/[^0-9]/g, ''); state.party.guestCount = n === '' ? '' : Number(n); },
      'party-host-name': function (v) { state.party.host.name = v; },
      'party-host-email': function (v) { state.party.host.email = v; },
      'party-waiver-name': function (v) { state.party.waiver.name = v; },
    };
    Object.keys(map).forEach(function (act) {
      var el = document.querySelector('[data-act="' + act + '"]');
      if (el) map[act](el.value);
    });
  }

  function submitPartyBooking() {
    if (state.party.submitting) return;
    state.party.error = '';
    if (!state.party.slotId || !state.party.packageId) { state.party.error = 'Pick a date and a package.'; render(); return; }
    if (!partyChildNameOk()) { state.party.error = 'Add the birthday child\'s first and last name.'; render(); return; }
    if (!partyHostOk()) { state.party.error = 'Add your name and a valid email.'; render(); return; }
    if (!partyWaiverSigned()) { state.party.error = 'Sign the waiver to continue.'; render(); return; }
    state.party.submitting = true;
    render();

    var body = {
      locationId: state.loc,
      slotId: state.party.slotId,
      packageId: state.party.packageId,
      guestCount: partyGuestCount(),
      childName: String(state.party.child.name || '').trim(),
      childAge: state.party.child.age == null ? '' : String(state.party.child.age),
      hostName: String(state.party.host.name || '').trim(),
      hostEmail: String(state.party.host.email || '').trim(),
      addons: state.party.addons.slice(),
      waiver: { accepted: true, signerName: String(state.party.waiver.name || '').trim() },
      clientKey: 'preview-' + Date.now().toString(36),
    };

    campApi('/v1/public/party-booking/book', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then(function (data) {
      var booking = data && data.booking;
      state.party.booking = booking || null;
      var key = booking && booking.bookingKey;
      if (!key) throw new Error('no booking key');
      return campApi('/v1/public/party-booking/book/' + encodeURIComponent(key) + '/complete', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
    }).then(function (complete) {
      finishParty(complete && complete.disabled ? 'gated' : 'live');
    }).catch(function () {
      finishParty('sample');
    });
  }

  function finishParty(mode) {
    state.party.submitting = false;
    state.party.done = {
      mode: mode,
      child: String(state.party.child.name || 'Birthday child').trim(),
      host: String(state.party.host.name || '').trim(),
      email: String(state.party.host.email || '').trim(),
      guestCount: partyGuestCount(),
      totalCents: partyTotalCents(),
      invoiceNumber: (state.party.booking && state.party.booking.bookingKey) || 'party_preview',
    };
    state.party.step = 'done';
    render();
  }

  function dayLabel(days) {
    if (days.length === 5) return 'Mon–Fri';
    return days.slice().sort(function (a, b) { return a - b; }).map(function (day) { return DAY_NAMES[day - 1]; }).join(' ');
  }

  function afterRows() {
    return state.after.enrolled.concat(state.after.added);
  }

  function afterLines() {
    return afterRows().map(function (row) {
      var count = row.days.length;
      if (!AFTER_PRICE[count]) return null;
      return {
        lineId: 'as-' + row.childKey,
        childKey: row.childKey,
        label: childName(row.childKey) + ' · ' + dayLabel(row.days),
        program: 'afterschool',
        locationId: state.loc,
        unitPriceCents: AFTER_PRICE[count],
      };
    }).filter(Boolean);
  }

  function dayButtons(row, enrolled) {
    return '<div class="days" role="group" aria-label="Days for ' + esc(childName(row.childKey)) + '">' + DAY_NAMES.map(function (name, index) {
      var day = index + 1;
      var on = row.days.indexOf(day) >= 0;
      return '<button type="button" class="day" data-act="after-day" data-child="' + esc(row.childKey) + '" data-day="' + day + '" data-enrolled="' + (enrolled ? '1' : '0') + '" aria-pressed="' + on + '">' + name + '</button>';
    }).join('') + '</div>';
  }

  function renderAfter() {
    var schools = SCHOOLS[state.loc];
    var school = schools[Math.min(state.after.school, schools.length - 1)];
    var enrolled = state.after.enrolled.map(function (row) {
      return '<article class="person"><div class="row"><strong>' + esc(childName(row.childKey)) + '</strong><span class="badge">Enrolled</span></div>' +
        '<p class="meta">' + esc(school) + ' · ' + esc(dayLabel(row.days)) + ' · Sample ' + esc(money(AFTER_PRICE[row.days.length] || 0)) + '</p>' +
        dayButtons(row, true) + '</article>';
    }).join('');
    var added = state.after.added.map(function (row) {
      return '<article class="person"><div class="row"><strong>' + esc(childName(row.childKey)) + '</strong>' +
        '<button type="button" class="textbtn" data-act="remove-after" data-id="' + esc(row.childKey) + '">Remove</button></div>' +
        '<p class="meta">New sibling · ' + esc(dayLabel(row.days) || 'Pick days') + '</p>' + dayButtons(row, false) + '</article>';
    }).join('');
    var options = schools.map(function (name, index) {
      return '<option value="' + index + '"' + (index === state.after.school ? ' selected' : '') + '>' + esc(name) + '</option>';
    }).join('');
    var contacts = state.after.contacts.map(function (row) {
      return '<article class="contact"><div class="row"><strong>' + esc(row.name) + '</strong>' +
        '<button type="button" class="textbtn" data-act="remove-contact" data-id="' + esc(row.id) + '">Remove</button></div>' +
        '<p class="meta">' + esc(row.relation) + (row.note ? ' · ' + esc(row.note) : '') + '</p></article>';
    }).join('');
    var relations = RELATIONS.map(function (name) {
      return '<option' + (name === state.after.draftRelation ? ' selected' : '') + '>' + esc(name) + '</option>';
    }).join('');
    var stage = '<section class="hero"><p class="kicker">' + esc(locName()) + '</p><h1>Afterschool</h1>' +
      '<p class="lede">Enroll, add a sibling, and update pickup contacts from this page.</p></section>' +
      '<label>School pickup<select data-act="after-school">' + options + '</select></label>' +
      '<div class="section"><h2>Enrolled now</h2>' + enrolled + '</div>' +
      '<div class="section"><h2>Siblings in this checkout</h2>' + added +
      '<button type="button" class="btn" data-act="add-after">Add a sibling</button></div>' +
      '<div class="section"><h2>Authorized pickup</h2><p class="meta">Names and notes only. Sample contacts.</p><div class="contacts">' + contacts + '</div>' +
      '<div class="stack"><label>Name<input id="gn-contact-name" maxlength="40" autocomplete="off" placeholder="Sample contact" value="' + esc(state.after.draftName) + '"></label>' +
      '<label>Relationship<select id="gn-contact-relation">' + relations + '</select></label>' +
      '<label>Note<input id="gn-contact-note" maxlength="80" autocomplete="off" value="' + esc(state.after.draftNote) + '"></label>' +
      '<button type="button" class="btn ghost" data-act="add-contact">Save pickup contact</button></div></div>' +
      '<div class="section"><label>Schedule note<textarea id="gn-note" maxlength="240">' + esc(state.after.note) + '</textarea></label></div>';
    return shell(stage, summary(afterLines()));
  }

  function render() {
    var html = state.flow === 'camp' ? renderCamp()
      : state.flow === 'afterschool' ? renderAfter()
      : state.flow === 'party' ? renderParty()
      : renderAcademy();
    document.getElementById('app').innerHTML = html;
    var name = state.flow === 'camp' ? 'Summer Camp'
      : state.flow === 'afterschool' ? 'Afterschool'
      : state.flow === 'party' ? 'Birthday Parties'
      : 'Ninja Movement Academy';
    document.title = name + ' · Go Ninja sample preview';
  }

  function syncUrl() {
    var hash = state.flow === 'camp' ? '#camp'
      : state.flow === 'afterschool' ? '#afterschool'
      : state.flow === 'party' ? '#party'
      : '#academy';
    history.replaceState(null, '', location.pathname + '?loc=' + state.loc + hash);
  }

  function capture() {
    var note = document.getElementById('gn-note');
    if (note) state.after.note = note.value;
    var name = document.getElementById('gn-contact-name');
    if (name) state.after.draftName = name.value;
    var relation = document.getElementById('gn-contact-relation');
    if (relation) state.after.draftRelation = relation.value;
    var extra = document.getElementById('gn-contact-note');
    if (extra) state.after.draftNote = extra.value;
    if (state.flow === 'camp') captureCamp();
    if (state.flow === 'party') capturePartyInputs();
  }

  // Read camp text inputs into state before any re-render, so typing is never lost.
  function captureCamp() {
    document.querySelectorAll('[data-act="camp-kid-name"]').forEach(function (el) {
      var kid = campKidById(el.getAttribute('data-id'));
      if (kid) kid.name = el.value;
    });
    document.querySelectorAll('[data-act="camp-kid-age"]').forEach(function (el) {
      var kid = campKidById(el.getAttribute('data-id'));
      if (!kid) return;
      var v = String(el.value || '').replace(/[^0-9]/g, '');
      kid.age = v === '' ? null : Number(v);
    });
    document.querySelectorAll('[data-act="camp-waiver-name"]').forEach(function (el) {
      var id = el.getAttribute('data-id');
      var w = state.camp.waivers[id] || (state.camp.waivers[id] = { name: '', agree: false });
      w.name = el.value;
    });
    var cn = document.querySelector('[data-act="camp-contact-name"]');
    if (cn) state.camp.contact.name = cn.value;
    var ce = document.querySelector('[data-act="camp-contact-email"]');
    if (ce) state.camp.contact.email = ce.value;
  }

  function nextChild(used) {
    return CHILDREN.filter(function (row) { return used.indexOf(row.key) < 0; })[0] || null;
  }

  function findAfter(key, enrolled) {
    var list = enrolled ? state.after.enrolled : state.after.added;
    return list.filter(function (row) { return row.childKey === key; })[0];
  }

  function onClick(event) {
    var el = event.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    if (act === 'flow') {
      event.preventDefault();
      capture();
      state.flow = el.getAttribute('data-id');
      syncUrl();
      render();
      return;
    }
    capture();
    if (act === 'loc') {
      state.loc = el.getAttribute('data-id') === 'goninjaV' ? 'goninjaV' : 'goninjaW';
      state.academy.forEach(function (row) { if (!slotById(row.slotId)) row.slotId = slots()[0].id; });
      // Camp weeks are per-location; reseed with sample for the new loc, drop selected
      // weeks, and re-attempt the live fetch.
      state.campWeeks = sampleCampWeeks(state.loc);
      state.campSource = 'sample';
      state.camp.weeks = [];
      loadCampWeeks();
      // Party catalog is per-location too; reseed sample, drop selections, refetch.
      partyCatalog = null;
      state.party.slotId = '';
      state.party.packageId = '';
      state.party.addons = [];
      loadPartyCatalog();
      syncUrl();
      render();
      return;
    }
    if (act === 'track') { state.track = el.getAttribute('data-id'); render(); return; }
    if (act === 'add-slot' || act === 'add-academy') {
      var next = nextChild(state.academy.map(function (row) { return row.childKey; }));
      if (!next) return;
      var slotId = act === 'add-slot' ? el.getAttribute('data-id') : slots()[0].id;
      state.academy.push({ childKey: next.key, slotId: slotId });
      render();
      return;
    }
    if (act === 'remove-academy') {
      state.academy = state.academy.filter(function (row) { return row.childKey !== el.getAttribute('data-id'); });
      render();
      return;
    }
    if (act === 'camp-week') {
      var weekId = el.getAttribute('data-id');
      var week = campWeekById(weekId);
      if (!week || week.full) return;
      if (state.camp.weeks.indexOf(weekId) >= 0) state.camp.weeks = state.camp.weeks.filter(function (w) { return w !== weekId; });
      else state.camp.weeks.push(weekId);
      state.camp.error = '';
      render();
      return;
    }
    if (act === 'camp-add-kid') {
      kidSeq += 1;
      state.camp.kids.push({ id: 'k' + kidSeq, name: '', age: null });
      state.camp.error = '';
      render();
      return;
    }
    if (act === 'camp-remove-kid') {
      if (state.camp.kids.length <= 1) return;
      var rid = el.getAttribute('data-id');
      state.camp.kids = state.camp.kids.filter(function (k) { return k.id !== rid; });
      delete state.camp.waivers[rid];
      state.camp.error = '';
      render();
      return;
    }
    if (act === 'camp-next') { campNextStep(); return; }
    if (act === 'camp-back') { campBackStep(); return; }
    if (act === 'camp-complete') { submitCampRegistration(); return; }
    if (act === 'camp-start-over') {
      state.camp = freshCamp();
      render();
      return;
    }
    if (act === 'party-slot') {
      state.party.slotId = state.party.slotId === el.getAttribute('data-id') ? '' : el.getAttribute('data-id');
      state.party.error = '';
      render();
      return;
    }
    if (act === 'party-package') {
      state.party.packageId = el.getAttribute('data-id');
      state.party.error = '';
      render();
      return;
    }
    if (act === 'party-addon') {
      var code = el.getAttribute('data-id');
      var at = state.party.addons.indexOf(code);
      if (at >= 0) state.party.addons.splice(at, 1);
      else state.party.addons.push(code);
      render();
      return;
    }
    if (act === 'party-next') { partyNextStep(); return; }
    if (act === 'party-back') { partyBackStep(); return; }
    if (act === 'party-complete') { submitPartyBooking(); return; }
    if (act === 'party-start-over') {
      state.party = freshParty();
      render();
      return;
    }
    if (act === 'after-day') {
      var person = findAfter(el.getAttribute('data-child'), el.getAttribute('data-enrolled') === '1');
      if (!person) return;
      var day = Number(el.getAttribute('data-day'));
      if (person.days.indexOf(day) >= 0) person.days = person.days.filter(function (item) { return item !== day; });
      else person.days.push(day);
      render();
      return;
    }
    if (act === 'add-after') {
      var afterNext = nextChild(afterRows().map(function (row) { return row.childKey; }));
      if (afterNext) state.after.added.push({ childKey: afterNext.key, days: [1, 2, 3, 4, 5] });
      render();
      return;
    }
    if (act === 'remove-after') {
      state.after.added = state.after.added.filter(function (row) { return row.childKey !== el.getAttribute('data-id'); });
      render();
      return;
    }
    if (act === 'add-contact') {
      var contactName = state.after.draftName.trim();
      if (contactName.length < 2) return;
      if (contactName.indexOf('://') >= 0 || state.after.draftNote.indexOf('://') >= 0) return;
      state.after.contacts.push({
        id: 'c' + Date.now().toString(36),
        name: contactName.slice(0, 40),
        relation: state.after.draftRelation,
        note: state.after.draftNote.trim().slice(0, 80),
      });
      state.after.draftName = '';
      state.after.draftNote = '';
      render();
      return;
    }
    if (act === 'remove-contact') {
      state.after.contacts = state.after.contacts.filter(function (row) { return row.id !== el.getAttribute('data-id'); });
      render();
    }
  }

  function onChange(event) {
    var el = event.target;
    var act = el.getAttribute('data-act');
    if (act === 'academy-slot') {
      var row = state.academy.filter(function (item) { return item.childKey === el.getAttribute('data-id'); })[0];
      if (row) row.slotId = el.value;
      render();
      return;
    }
    if (act === 'camp-waiver-agree') {
      captureCamp(); // keep any typed waiver names / contact fields
      var id = el.getAttribute('data-id');
      var w = state.camp.waivers[id] || (state.camp.waivers[id] = { name: '', agree: false });
      w.agree = !!el.checked;
      state.camp.error = '';
      render();
      return;
    }
    // Camp text inputs commit on blur (change) — capture + re-render so the cart,
    // waiver badges, and validation stay current without stealing focus mid-type.
    if (act === 'camp-kid-name' || act === 'camp-kid-age' || act === 'camp-waiver-name' ||
        act === 'camp-contact-name' || act === 'camp-contact-email') {
      captureCamp();
      state.camp.error = '';
      render();
      return;
    }
    if (act === 'party-waiver-agree') {
      capturePartyInputs();
      state.party.waiver.agree = !!el.checked;
      state.party.error = '';
      render();
      return;
    }
    // Party text inputs commit on blur (change) — capture + re-render so the cart,
    // per-guest add-on totals, and validation stay current without stealing focus.
    if (act === 'party-child-name' || act === 'party-child-age' || act === 'party-guests' ||
        act === 'party-host-name' || act === 'party-host-email' || act === 'party-waiver-name') {
      capturePartyInputs();
      state.party.error = '';
      render();
      return;
    }
    if (act === 'after-school') {
      state.after.school = Number(el.value) || 0;
      render();
    }
  }

  boot();
  document.getElementById('app').addEventListener('click', onClick);
  document.getElementById('app').addEventListener('change', onChange);
  window.addEventListener('hashchange', function () {
    capture();
    state.flow = flowFromHash();
    render();
  });
  render();
})();
