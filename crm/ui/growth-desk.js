/* Growth desk: fee pass-through, pipeline, lists, reviews, and owner questions.
   Sample families only. Sends and charges stay off. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CrmGrowth = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var SCHOOLS = {
    waunakee: 'LVLUP Waunakee', verona: 'LVLUP Verona', eastmad: 'LVLUP East Madison',
    deforest: 'LVLUP DeForest', goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
  };
  var PULSE = [
    { id: 'waunakee', drafts: 800000, shown: 6, closes: 3 },
    { id: 'verona', drafts: 600000, shown: 5, closes: 2 },
    { id: 'eastmad', drafts: 500000, shown: 4, closes: 2 },
    { id: 'deforest', drafts: 300000, shown: 2, closes: 1 },
    { id: 'goninjaW', drafts: 80000, shown: 3, closes: 2 },
    { id: 'goninjaV', drafts: 70000, shown: 2, closes: 1 },
  ];
  var DEFAULTS = { cardBps: 290, cardFixedCents: 30, achMode: 'percent', achBps: 80, achFlatCents: 0, tuition: true, events: false, parties: false };
  var TAX_DEFAULTS = { ratePercent: 0, tuition: false, proshop: true, events: false, parties: false, configured: false };
  var TAX_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var STAGES = [
    { id: 'new', title: 'New Lead' },
    { id: 'booked', title: 'Trial Booked' },
    { id: 'showed', title: 'Showed' },
    { id: 'noshow', title: 'No-Show' },
    { id: 'enrolled', title: 'Enrolled' },
  ];
  var PIPELINE = [
    { id: 'casey', first: 'Casey', last: 'Sample', school: 'waunakee', source: 'Website', stage: 'new', since: '2026-11-25', program: 'Taekwondo' },
    { id: 'indigo', first: 'Indigo', last: 'Sample', school: 'verona', source: 'Facebook', stage: 'new', since: '2026-11-16', program: 'Taekwondo' },
    { id: 'sage', first: 'Sage', last: 'Sample', school: 'eastmad', source: 'Google', stage: 'booked', since: '2026-11-26', program: 'Taekwondo' },
    { id: 'logan', first: 'Logan', last: 'Sample', school: 'deforest', source: 'Walk-in', stage: 'showed', since: '2026-11-22', program: 'Taekwondo' },
    { id: 'skyler', first: 'Skyler', last: 'Sample', school: 'goninjaV', source: 'Website', stage: 'noshow', since: '2026-11-12', program: 'Go Ninja' },
    { id: 'perry', first: 'Perry', last: 'Sample', school: 'goninjaW', source: 'Referral', stage: 'enrolled', since: '2026-11-20', program: 'Go Ninja' },
  ];
  var ROSTER = [
    { id: 'riley', first: 'Riley', last: 'Sample', role: 'student', school: 'waunakee', program: 'Taekwondo', rank: 'Yellow', source: 'Referral', tag: 'Active', streak: 'active', birthday: '11-30' },
    { id: 'morgan', first: 'Morgan', last: 'Sample', role: 'student', school: 'waunakee', program: 'Taekwondo', rank: 'Yellow', source: 'Website', tag: 'Active', streak: 'active', birthday: '03-02' },
    { id: 'rowan', first: 'Rowan', last: 'Sample', role: 'student', school: 'waunakee', program: 'Taekwondo', rank: 'Camo', source: 'Walk-in', tag: 'Active', streak: 'miss14', birthday: '12-09' },
    { id: 'harper', first: 'Harper', last: 'Sample', role: 'student', school: 'eastmad', program: 'Taekwondo', rank: 'Green', source: 'Google', tag: 'Active', streak: 'active', birthday: '12-06' },
    { id: 'finley', first: 'Finley', last: 'Sample', role: 'student', school: 'eastmad', program: 'Taekwondo', rank: 'White', source: 'Facebook', tag: 'Active', streak: 'miss14', birthday: '01-14' },
    { id: 'blake', first: 'Blake', last: 'Sample', role: 'student', school: 'verona', program: 'Taekwondo', rank: 'Red', source: 'Website', tag: 'Active', streak: 'active', birthday: '07-04' },
    { id: 'quinn', first: 'Quinn', last: 'Sample', role: 'student', school: 'deforest', program: 'Taekwondo', rank: 'Green', source: 'Referral', tag: 'Active', streak: 'miss14', birthday: '12-11' },
    { id: 'avery', first: 'Avery', last: 'Sample', role: 'student', school: 'goninjaW', program: 'Go Ninja', rank: 'White', source: 'Website', tag: 'Active', streak: 'miss14', birthday: '12-04' },
    { id: 'robin', first: 'Robin', last: 'Sample', role: 'student', school: 'goninjaW', program: 'Go Ninja', rank: 'Yellow', source: 'Walk-in', tag: 'Active', streak: 'active', birthday: '05-20' },
    { id: 'taylor', first: 'Taylor', last: 'Sample', role: 'student', school: 'goninjaV', program: 'Go Ninja', rank: 'Orange', source: 'Google', tag: 'Active', streak: 'active', birthday: '08-18' },
    { id: 'casey', first: 'Casey', last: 'Sample', role: 'lead', school: 'waunakee', program: 'Taekwondo', rank: 'New', source: 'Website', tag: 'Trial', streak: 'active', birthday: '04-04' },
    { id: 'indigo', first: 'Indigo', last: 'Sample', role: 'lead', school: 'verona', program: 'Taekwondo', rank: 'New', source: 'Facebook', tag: 'Trial', streak: 'active', birthday: '09-09' },
    { id: 'skyler', first: 'Skyler', last: 'Sample', role: 'lead', school: 'goninjaV', program: 'Go Ninja', rank: 'New', source: 'Website', tag: 'No-show', streak: 'miss14', birthday: '06-06' },
  ];
  var LISTS = [
    { id: 'yellow-lvlup', name: 'Yellow belts', filters: { role: 'student', rank: 'Yellow', program: 'Taekwondo' } },
    { id: 'miss-14', name: 'Missed 14 days', filters: { role: 'student', streak: 'miss14' } },
    { id: 'web-trials', name: 'Website trials', filters: { role: 'lead', source: 'Website' } },
  ];
  var REVIEWS = [
    { id: 'rev-harper', personId: 'harper', name: 'Harper Sample', schoolName: 'LVLUP East Madison', ruleLabel: '30 days enrolled', status: 'pending' },
    { id: 'rev-morgan', personId: 'morgan', name: 'Morgan Sample', schoolName: 'LVLUP Waunakee', ruleLabel: 'First belt test', status: 'asked' },
    { id: 'rev-avery', personId: 'avery', name: 'Avery Sample', schoolName: 'Go Ninja Waunakee', ruleLabel: 'Birthday party', status: 'posted' },
  ];
  var REFERRALS = [
    { id: 'ref-jordan', referrer: 'Jordan Sample', friend: 'Riley Sample', schoolName: 'LVLUP Waunakee', perk: 'Buddy pass', status: 'earned' },
    { id: 'ref-harper', referrer: 'Harper Sample', friend: 'Finley Sample', schoolName: 'LVLUP East Madison', perk: 'Class credit', status: 'used' },
    { id: 'ref-robin', referrer: 'Robin Sample', friend: 'Perry Sample', schoolName: 'Go Ninja Waunakee', perk: 'Buddy pass', status: 'earned' },
  ];

  function daysBetween(from, to) {
    return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
  }

  function feeGroup(categoryId) {
    if (categoryId === 'tuition' || categoryId === 'gn_classes' || categoryId === 'gn_after_school' || categoryId === 'private_lessons') return 'tuition';
    if (categoryId === 'retail' || categoryId === 'gn_retail') return 'proshop';
    if (categoryId === 'events' || categoryId === 'gn_events' || categoryId === 'tournaments' || categoryId === 'gn_summer_camp') return 'events';
    if (categoryId === 'lvlup_parties' || categoryId === 'gn_parties') return 'parties';
    if (categoryId === 'belt_test') return 'belt_test';
    return 'other';
  }

  function policyFeeCents(line, schedule) {
    var captured = Math.max(0, line.grossCents - (line.creditCents || 0));
    if (captured <= 0) return 0;
    var group = feeGroup(line.categoryId);
    if (group === 'proshop' || group === 'belt_test' || group === 'other') return 0;
    var method = line.method === 'ach' ? 'ach' : line.method === 'card' ? 'card' : 'other';
    if (method === 'other') return 0;
    var on = group === 'tuition' ? schedule.tuition : group === 'events' ? schedule.events : schedule.parties;
    if (!on) return 0;
    if (method === 'ach') return schedule.achMode === 'flat' ? schedule.achFlatCents : Math.round(captured * schedule.achBps / 10000);
    return Math.round(captured * schedule.cardBps / 10000) + schedule.cardFixedCents;
  }

  function bag(store) {
    if (!store.growth || typeof store.growth !== 'object') {
      store.growth = { schedule: null, passExport: true, moves: {}, reviewStatus: {}, chat: false, answer: null, view: 'pipeline', listId: 'yellow-lvlup' };
    }
    var g = store.growth;
    g.moves = g.moves || {};
    g.reviewStatus = g.reviewStatus || {};
    if (g.passExport == null) g.passExport = true;
    if (!g.view) g.view = 'pipeline';
    if (!g.listId) g.listId = 'yellow-lvlup';
    return g;
  }

  function scheduleOf(store) {
    var saved = bag(store).schedule;
    var schedule = Object.assign({}, DEFAULTS, saved || {});
    schedule.tuition = schedule.tuition !== false;
    schedule.events = schedule.events === true;
    schedule.parties = schedule.parties === true;
    schedule.achMode = schedule.achMode === 'flat' ? 'flat' : 'percent';
    return schedule;
  }

  function taxSchoolOf(ctx) {
    var g = bag(ctx.store);
    var picked = g.taxSchool;
    if (TAX_SCHOOLS.indexOf(picked) >= 0) return picked;
    if (ctx.schoolId && TAX_SCHOOLS.indexOf(ctx.schoolId) >= 0) return ctx.schoolId;
    return 'waunakee';
  }

  function taxOf(store, school) {
    var saved = (bag(store).tax || {})[school];
    var row = Object.assign({}, TAX_DEFAULTS, saved || {});
    row.ratePercent = Number(row.ratePercent);
    if (!isFinite(row.ratePercent)) row.ratePercent = 0;
    row.tuition = row.tuition === true;
    row.proshop = row.proshop !== false;
    row.events = row.events === true;
    row.parties = row.parties === true;
    return row;
  }

  function formatTaxPercent(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return '0';
    return String(n.toFixed(3)).replace(/\.?0+$/, '');
  }

  function parseTaxPercent(raw) {
    var text = String(raw == null ? '' : raw).trim();
    if (!/^(?:\d+)(?:\.\d{1,3})?$/.test(text)) return { ok: false, message: 'Enter a tax rate from 0% to 20%, with up to 3 decimal places.' };
    var n = Number(text);
    if (!isFinite(n) || n < 0 || n > 20) return { ok: false, message: 'Tax rate must be from 0% to 20%.' };
    return { ok: true, value: n };
  }

  function taxPreviewCents(amountCents, settings) {
    if (!settings || !(settings.ratePercent > 0) || !settings.proshop) return 0;
    return Math.round(amountCents * Math.round(settings.ratePercent * 1000) / 100000);
  }

  function exportSchedule(store) {
    if (bag(store).passExport === false) return undefined;
    return scheduleOf(store);
  }

  function dollars(cents) {
    var sign = cents < 0 ? '-' : '';
    var abs = Math.abs(cents);
    return sign + '$' + (abs / 100).toFixed(2);
  }

  function feePreview(schedule) {
    return {
      cardTuitionFeeCents: policyFeeCents({ categoryId: 'tuition', grossCents: 20900, method: 'card' }, schedule),
      achTuitionFeeCents: policyFeeCents({ categoryId: 'tuition', grossCents: 20900, method: 'ach' }, schedule),
      cardShopFeeCents: policyFeeCents({ categoryId: 'retail', grossCents: 4500, method: 'card' }, schedule),
      cardPartyFeeCents: policyFeeCents({ categoryId: 'lvlup_parties', grossCents: 21900, method: 'card' }, schedule),
      beltTestPassedCents: policyFeeCents({ categoryId: 'belt_test', grossCents: 0, method: 'card' }, schedule),
    };
  }

  function cards(store, asOf) {
    var moves = bag(store).moves;
    return PIPELINE.map(function (card) {
      var move = moves[card.id];
      var stage = move ? move.stage : card.stage;
      var since = move ? move.since : card.since;
      var days = Math.max(0, daysBetween(since, asOf));
      return Object.assign({}, card, { stage: stage, since: since, daysInStage: days, stalled: stage !== 'enrolled' && days >= 7, schoolName: SCHOOLS[card.school] });
    });
  }

  function matchList(filters) {
    return ROSTER.filter(function (person) {
      if (filters.role && filters.role !== 'any' && person.role !== filters.role) return false;
      if (filters.rank && person.rank !== filters.rank) return false;
      if (filters.program && person.program !== filters.program) return false;
      if (filters.school && person.school !== filters.school) return false;
      if (filters.source && person.source !== filters.source) return false;
      if (filters.tag && person.tag !== filters.tag) return false;
      if (filters.streak && filters.streak !== 'any' && person.streak !== filters.streak) return false;
      return true;
    });
  }

  function birthdays(asOf) {
    var start = Date.parse(asOf + 'T00:00:00Z');
    var year = Number(asOf.slice(0, 4));
    return ROSTER.filter(function (person) { return person.role === 'student'; }).map(function (person) {
      var parts = person.birthday.split('-');
      var when = Date.UTC(year, Number(parts[0]) - 1, Number(parts[1]));
      if (when < start) when = Date.UTC(year + 1, Number(parts[0]) - 1, Number(parts[1]));
      var days = Math.round((when - start) / 86400000);
      return { id: person.id, name: person.first + ' ' + person.last, first: person.first, days: days, on: new Date(when).toISOString().slice(0, 10), program: person.program, school: person.school, schoolName: SCHOOLS[person.school] };
    }).filter(function (row) { return row.days >= 0 && row.days <= 14; }).sort(function (a, b) { return a.days - b.days; });
  }

  function metricsQuestion(question) {
    var q = String(question || '').toLowerCase();
    if (/best trial|at risk|quit|birthday|next month revenue|projected revenue/.test(q)) return false;
    return /attrition|churn|retention|net member|cac|acquisition|ad spend|marketing spend|new lead|first class|lifespan|ltv|arpm|payback|new member|lead to member|by school and channel/.test(q);
  }

  function answerQuestion(question, asOf) {
    var lib = typeof globalThis !== 'undefined' ? globalThis.LvlupGrowth : null;
    if (lib && metricsQuestion(question)) {
      var cells = lib.demoCells();
      var answered = lib.answerGrowthQuestion(question, { scope: 'all', asOf: asOf, cells: cells });
      return { title: 'Growth & Metrics', detail: answered.answer, rows: [] };
    }
    var q = String(question || '').toLowerCase();
    if (/risk|quit|miss/.test(q)) {
      var rows = ROSTER.filter(function (person) { return person.streak === 'miss14' && person.role === 'student'; });
      return { title: 'Students at risk of quitting', detail: 'Attendance dropped off the sample roster.', rows: rows.map(function (person) { return person.first + ' ' + person.last + ' · ' + SCHOOLS[person.school]; }) };
    }
    if (/revenue|next month|project/.test(q)) {
      return { title: 'Projected revenue next month', detail: 'Sandbox scheduled drafts. This is not a GymDesk total.', rows: PULSE.map(function (row) { return SCHOOLS[row.id] + ' · drafts ' + dollars(row.drafts).replace(/\.00$/, ''); }) };
    }
    if (/trial|conversion|best school/.test(q)) {
      var ranked = PULSE.map(function (row) {
        return { name: SCHOOLS[row.id], pct: row.shown ? Math.round((row.closes / row.shown) * 100) : 0 };
      }).sort(function (a, b) { return b.pct - a.pct; });
      return { title: 'Best trial conversion', detail: ranked[0].name + ' closes ' + ranked[0].pct + '% of trials that show.', rows: ranked.map(function (row) { return row.name + ' · ' + row.pct + '%'; }) };
    }
    if (/birthday/.test(q)) {
      return { title: 'Birthdays in the next 14 days', detail: 'Buddy-pass drafts stay in the CRM.', rows: birthdays(asOf).map(function (row) { return row.name + ' · ' + row.on + ' · ' + row.days + ' days'; }) };
    }
    return { title: 'Pick a question', detail: 'Ask about risk, next month revenue, trial conversion, or birthdays.', rows: [] };
  }

  function post(ctx, body) {
    if (!ctx.live || !ctx.api) return Promise.resolve({ demo: true });
    body.asOf = ctx.asOf;
    return ctx.api('/v1/studio/growth', { method: 'POST', body: body });
  }

  function done(ctx, res, text) {
    ctx.ui.holdScroll = true;
    if (!ctx.live || !res || res.demo || res.ok) ctx.toast('ok', text);
    else ctx.toast('bad', (res.body && res.body.error && res.body.error.message) || 'The CRM did not save that. It is only on this device.');
  }

  /* The fee and tax panels are for the preview studio. The live CRM saves both in Settings. */
  function feePanel(ctx) {
    var esc = ctx.esc;
    var schedule = scheduleOf(ctx.store);
    var preview = feePreview(schedule);
    var g = bag(ctx.store);
    function toggle(key, label, on, locked, note) {
      return '<div class="fee-row"><div><strong>' + esc(label) + '</strong><span class="meta">' + esc(note) + '</span></div>' +
        (locked
          ? '<span class="badge">' + esc(on ? 'On' : 'Off') + ' · locked</span>'
          : '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="fee-toggle" data-key="' + key + '">' + (on ? 'On' : 'Off') + '</button>') +
        '</div>';
    }
    return '<section class="fee-panel"><h2>Processing fee pass-through</h2>' +
      '<p class="lede">Tuition can pass the card or ACH fee. Pro Shop never does. Belt testing is included with tuition. Nothing is charged from this screen.</p>' +
      '<div class="fee-grid"><label>Card percent<input id="fee-card-pct" inputmode="decimal" value="' + esc((schedule.cardBps / 100).toFixed(1)) + '"></label>' +
      '<label>Card fixed fee<input id="fee-card-fixed" inputmode="decimal" value="' + esc((schedule.cardFixedCents / 100).toFixed(2)) + '"></label>' +
      '<label>ACH style<select id="fee-ach-mode"><option value="percent"' + (schedule.achMode === 'percent' ? ' selected' : '') + '>Percent</option><option value="flat"' + (schedule.achMode === 'flat' ? ' selected' : '') + '>Flat</option></select></label>' +
      '<label>ACH percent<input id="fee-ach-pct" inputmode="decimal" value="' + esc((schedule.achBps / 100).toFixed(1)) + '"></label>' +
      '<label>ACH flat fee<input id="fee-ach-flat" inputmode="decimal" value="' + esc((schedule.achFlatCents / 100).toFixed(2)) + '"></label></div>' +
      '<button type="button" class="big" data-act="fee-save">Save fee settings</button>' +
      '<div class="fee-matrix">' +
      toggle('tuition', 'Tuition / Memberships', schedule.tuition, false, 'Pass card and ACH fees') +
      toggle('proshop', 'Pro Shop Purchases', false, true, 'Never passed on. This stays off.') +
      toggle('events', 'Events / Clinics', schedule.events, false, 'Off until you turn it on') +
      toggle('parties', 'Birthday Parties', schedule.parties, false, 'Off until you turn it on') +
      '</div>' +
      '<p class="fee-note">Belt testing is included with tuition.</p>' +
      '<div class="fee-pair"><article class="card"><h3>Tuition · $209.00</h3><p>Card fee <strong>' + esc(dollars(preview.cardTuitionFeeCents)) + '</strong></p><p>ACH fee <strong>' + esc(dollars(preview.achTuitionFeeCents)) + '</strong></p></article>' +
      '<article class="card"><h3>Pro Shop · $45.00</h3><p>Card fee <strong>' + esc(dollars(preview.cardShopFeeCents)) + '</strong></p><p>ACH fee <strong>$0.00</strong></p><p class="meta">Party card fee ' + esc(dollars(preview.cardPartyFeeCents)) + ' when that switch is on.</p></article></div>' +
      '<button type="button" class="chip' + (g.passExport !== false ? ' on' : '') + '" data-act="fee-export">' + (g.passExport !== false ? 'QuickBooks preview uses this policy' : 'QuickBooks preview uses the old card fee') + '</button>' +
      '<p class="meta">The fee column on the export below follows this switch. Pro Shop stays $0 either way when the policy is on.</p></section>';
  }

  function taxPanel(ctx) {
    var esc = ctx.esc;
    var school = taxSchoolOf(ctx);
    var settings = taxOf(ctx.store, school);
    var preview = taxPreviewCents(4500, settings);
    function toggle(key, label, on, note) {
      return '<div class="fee-row"><div><strong>' + esc(label) + '</strong><span class="meta">' + esc(note) + '</span></div>' +
        '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="tax-toggle" data-key="' + key + '">' + (on ? 'On' : 'Off') + '</button>' +
        '</div>';
    }
    var chips = TAX_SCHOOLS.map(function (id) {
      return '<button type="button" class="chip' + (id === school ? ' on' : '') + '" data-act="tax-school" data-id="' + id + '">' + esc(SCHOOLS[id]) + '</button>';
    }).join('');
    return '<section class="fee-panel tax-panel"><h2>Sales tax</h2>' +
      '<p class="lede">Set the sales-tax rate for each school and choose what is taxed. A school with no saved rate charges 0%. Tuition stays off unless you turn it on. Nothing is charged from this screen.</p>' +
      '<div class="chips tax-schools" aria-label="School">' + chips + '</div>' +
      '<div class="fee-grid tax-grid"><label>Tax rate (%)<input id="tax-rate-pct" inputmode="decimal" value="' + esc(formatTaxPercent(settings.ratePercent)) + '" placeholder="5.5"></label></div>' +
      '<button type="button" class="big" data-act="tax-save">Save tax settings</button>' +
      '<p class="tax-status meta" id="tax-save-status" role="status">' + esc(ctx.ui.taxSaveStatus || '') + '</p>' +
      '<div class="fee-matrix">' +
      toggle('tuition', 'Tuition / Memberships', settings.tuition, 'Off unless you turn it on') +
      toggle('proshop', 'Pro Shop Purchases', settings.proshop, 'On for retail unless you turn it off') +
      toggle('events', 'Events / Clinics', settings.events, 'Off until you turn it on') +
      toggle('parties', 'Birthday Parties', settings.parties, 'Off until you turn it on') +
      '</div>' +
      '<div class="fee-pair"><article class="card"><h3>Pro Shop · $45.00</h3><p>Sales tax <strong>' + esc(dollars(preview)) + '</strong></p><p class="meta">' + esc(SCHOOLS[school]) + ' · ' + esc(formatTaxPercent(settings.ratePercent)) + '%</p></article>' +
      '<article class="card"><h3>Tuition · $209.00</h3><p>Sales tax <strong>' + esc(dollars(settings.tuition && settings.ratePercent > 0 ? Math.round(20900 * Math.round(settings.ratePercent * 1000) / 100000) : 0)) + '</strong></p><p class="meta">Tuition stays untaxed while that switch is off.</p></article></div>' +
      '</section>';
  }

  function isoDate(d) {
    return d.toISOString().slice(0, 10);
  }

  function taxReportWindow(preset, asOf, customFrom, customTo) {
    var today = asOf || isoDate(new Date());
    var y = Number(today.slice(0, 4));
    var m = Number(today.slice(5, 7));
    function monthStart(year, month) { return year + '-' + String(month).padStart(2, '0') + '-01'; }
    function monthEnd(year, month) { return isoDate(new Date(Date.UTC(year, month, 0))); }
    if (preset === 'last-month') {
      var lm = m === 1 ? 12 : m - 1;
      var ly = m === 1 ? y - 1 : y;
      return { from: monthStart(ly, lm), to: monthEnd(ly, lm) };
    }
    if (preset === 'this-quarter' || preset === 'last-quarter') {
      var q = Math.floor((m - 1) / 3);
      if (preset === 'last-quarter') q -= 1;
      var qy = y;
      if (q < 0) { q = 3; qy -= 1; }
      var startM = q * 3 + 1;
      return { from: monthStart(qy, startM), to: preset === 'this-quarter' ? today : monthEnd(qy, startM + 2) };
    }
    if (preset === 'this-year') return { from: y + '-01-01', to: today };
    if (preset === 'custom' && customFrom && customTo) return { from: customFrom, to: customTo };
    return { from: monthStart(y, m), to: today };
  }

  function emptyTaxReport(school) {
    var ids = school && school !== 'all' && TAX_SCHOOLS.indexOf(school) >= 0 ? [school] : TAX_SCHOOLS;
    return {
      rows: ids.map(function (id) {
        return { locationId: id, locationLabel: SCHOOLS[id], grossSalesCents: 0, taxableSalesCents: 0, exemptSalesCents: 0, taxRatePercent: 0, taxCollectedCents: 0, taxSource: 'none', paymentCount: 0, unrecordedTaxCount: 0 };
      }),
      totals: { grossSalesCents: 0, taxableSalesCents: 0, exemptSalesCents: 0, taxCollectedCents: 0, paymentCount: 0, unrecordedTaxCount: 0, taxSource: 'none' },
      note: 'Sign in with finance access to load recorded payments. Tax collected stays $0.00 until a payment has a recorded tax amount. Nothing is estimated.',
    };
  }

  function loadTaxReport(ctx) {
    var ui = ctx.ui;
    var preset = ui.taxReportPreset || 'this-month';
    var school = ui.taxReportSchool || 'all';
    var win = taxReportWindow(preset, ctx.asOf, ui.taxReportFrom, ui.taxReportTo);
    var key = preset + '|' + school + '|' + win.from + '|' + win.to;
    if (!ctx.live || !ctx.api) {
      ui.taxReport = emptyTaxReport(school);
      ui.taxReportKey = key;
      return;
    }
    if (ui.taxReportKey === key && (ui.taxReport || ui.taxReportLoading || ui.taxReportError)) return;
    ui.taxReportLoading = true;
    ui.taxReportError = '';
    ui.taxReport = null;
    ui.taxReportKey = key;
    var path = '/v1/accounting/sales-tax-report?from=' + encodeURIComponent(win.from) + '&to=' + encodeURIComponent(win.to);
    if (school && school !== 'all') path += '&locationId=' + encodeURIComponent(school);
    ctx.api(path).then(function (res) {
      ui.taxReportLoading = false;
      if (ui.taxReportKey !== key) return;
      if (res && res.ok && res.body && res.body.rows) ui.taxReport = res.body;
      else ui.taxReportError = res && res.status === 403 ? 'Your login cannot see this report.' : 'The report did not load.';
      ctx.render();
    }).catch(function () {
      ui.taxReportLoading = false;
      ui.taxReportError = 'The report did not load.';
      ctx.render();
    });
  }

  function taxReportCsv(report) {
    var rows = (report && report.rows) || [];
    var totals = (report && report.totals) || {};
    function line(cols) { return cols.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(','); }
    var out = [line(['School', 'Gross Sales', 'Taxable Sales', 'Exempt Sales', 'Tax Rate (%)', 'Sales Tax Collected', 'Tax source'])];
    rows.forEach(function (row) {
      out.push(line([
        row.locationLabel || row.locationId,
        dollars(row.grossSalesCents || 0),
        dollars(row.taxableSalesCents || 0),
        dollars(row.exemptSalesCents || 0),
        formatTaxPercent(row.taxRatePercent || 0),
        dollars(row.taxCollectedCents || 0),
        row.taxSource === 'recorded' ? 'Recorded' : row.taxSource === 'mixed' ? 'Mixed' : 'No recorded tax',
      ]));
    });
    out.push(line(['TOTAL', dollars(totals.grossSalesCents || 0), dollars(totals.taxableSalesCents || 0), dollars(totals.exemptSalesCents || 0), '', dollars(totals.taxCollectedCents || 0), totals.taxSource === 'recorded' ? 'Recorded' : totals.taxSource === 'mixed' ? 'Mixed' : 'No recorded tax']));
    return out.join('\n') + '\n';
  }

  function taxReportHtml(ctx) {
    var esc = ctx.esc;
    loadTaxReport(ctx);
    var ui = ctx.ui;
    var preset = ui.taxReportPreset || 'this-month';
    var school = ui.taxReportSchool || 'all';
    var win = taxReportWindow(preset, ctx.asOf, ui.taxReportFrom, ui.taxReportTo);
    // Zeros only ever come from the server. Until then there is nothing to show or export.
    if (ctx.liveDesk && !ui.taxReport) {
      ui.taxReportView = null;
      return '<section class="fee-panel tax-report" id="sales-tax-report"><h2>Sales tax report</h2>' + (ui.taxReportError
        ? '<div class="note" role="alert"><p>' + esc(ui.taxReportError) + '</p>' + (/cannot see/.test(ui.taxReportError) ? '' : '<button type="button" class="big" data-act="tax-report-again">Try again</button>') + '</div>'
        : '<p class="quiet" role="status">Loading the report…</p>') + '</section>';
    }
    var report = ui.taxReport || emptyTaxReport(school);
    // One side of the CRM: its own locations, and a total of only those.
    var mine = ctx.sideSchools;
    if (mine && report.rows) {
      report = Object.assign({}, report, { rows: report.rows.filter(function (row) { return mine.indexOf(row.locationId) >= 0; }) });
      report.totals = report.rows.reduce(function (sum, row) {
        ['grossSalesCents', 'taxableSalesCents', 'exemptSalesCents', 'taxCollectedCents', 'paymentCount', 'unrecordedTaxCount'].forEach(function (key) { sum[key] = (sum[key] || 0) + (row[key] || 0); });
        var kind = row.taxSource || 'none';
        if (row.paymentCount || kind !== 'none') sum.taxSource = !sum.taxSource || sum.taxSource === kind ? kind : 'mixed';
        return sum;
      }, {});
      report.totals.taxSource = report.totals.taxSource || 'none';
    }
    if (school && school !== 'all' && report.rows) {
      report = Object.assign({}, report, { rows: report.rows.filter(function (row) { return row.locationId === school; }) });
      var filtered = report.rows[0] || {};
      report.totals = {
        grossSalesCents: filtered.grossSalesCents || 0,
        taxableSalesCents: filtered.taxableSalesCents || 0,
        exemptSalesCents: filtered.exemptSalesCents || 0,
        taxCollectedCents: filtered.taxCollectedCents || 0,
        paymentCount: filtered.paymentCount || 0,
        unrecordedTaxCount: filtered.unrecordedTaxCount || 0,
        taxSource: filtered.taxSource || 'none',
      };
    }
    var totals = report.totals || {};
    ui.taxReportView = report;
    var presets = [
      ['this-month', 'This month'], ['last-month', 'Last month'], ['this-quarter', 'This quarter'],
      ['last-quarter', 'Last quarter'], ['this-year', 'This year'], ['custom', 'Custom range'],
    ];
    var schoolOpts = '<option value="all"' + (school === 'all' ? ' selected' : '') + '>' + (mine ? 'All locations' : 'All schools') + '</option>' +
      TAX_SCHOOLS.filter(function (id) { return !mine || mine.indexOf(id) >= 0; }).map(function (id) { return '<option value="' + id + '"' + (school === id ? ' selected' : '') + '>' + esc(SCHOOLS[id]) + '</option>'; }).join('');
    var cards = [
      ['Total Sales', totals.grossSalesCents],
      ['Taxable Sales', totals.taxableSalesCents],
      ['Exempt / Non-taxable Sales', totals.exemptSalesCents],
      ['Sales Tax Collected', totals.taxCollectedCents],
    ].map(function (card) {
      return '<div class="card"><div class="meta">' + esc(card[0]) + '</div><div class="price">' + esc(shown(card[1] || 0)) + '</div></div>';
    }).join('');
    var body = (report.rows || []).map(function (row) {
      var source = row.taxSource === 'recorded' ? 'Recorded' : row.taxSource === 'mixed' ? 'Mixed · some payments have no recorded tax' : 'No recorded tax · $0.00 collected';
      return '<tr><td data-label="School">' + esc(row.locationLabel || row.locationId) + '</td><td class="num" data-label="Gross Sales">' + esc(shown(row.grossSalesCents || 0)) +
        '</td><td class="num" data-label="Taxable Sales">' + esc(shown(row.taxableSalesCents || 0)) + '</td><td class="num" data-label="Exempt Sales">' + esc(shown(row.exemptSalesCents || 0)) +
        '</td><td class="num" data-label="Tax Rate (%)">' + esc(formatTaxPercent(row.taxRatePercent || 0)) + '%</td><td class="num" data-label="Sales Tax Collected">' + esc(shown(row.taxCollectedCents || 0)) +
        '</td></tr>' + (row.taxSource === 'recorded' ? '' : '<tr class="tax-source-row"><td colspan="6"><span class="meta">' + esc(source) + '</span></td></tr>');
    }).join('');
    var cardsMobile = (report.rows || []).map(function (row) {
      var source = row.taxSource === 'recorded' ? 'Recorded' : row.taxSource === 'mixed' ? 'Mixed · some payments have no recorded tax' : 'No recorded tax · $0.00 collected';
      return '<article class="card tax-school-card"><strong>' + esc(row.locationLabel || row.locationId) + '</strong>' +
        '<p>Gross Sales <span class="tabular">' + esc(shown(row.grossSalesCents || 0)) + '</span></p>' +
        '<p>Taxable Sales <span class="tabular">' + esc(shown(row.taxableSalesCents || 0)) + '</span></p>' +
        '<p>Exempt Sales <span class="tabular">' + esc(shown(row.exemptSalesCents || 0)) + '</span></p>' +
        '<p>Tax Rate <span class="tabular">' + esc(formatTaxPercent(row.taxRatePercent || 0)) + '%</span></p>' +
        '<p>Sales Tax Collected <span class="tabular">' + esc(shown(row.taxCollectedCents || 0)) + '</span></p>' +
        (row.taxSource === 'recorded' ? '' : '<p class="meta">' + esc(source) + '</p>') + '</article>';
    }).join('');
    // With commas on the page. The spreadsheet has plain numbers.
    function shown(cents) { return (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    function monthName(key) { return new Date(key + '-15T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }); }
    function saleDay(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : ''; }
    var months = report.months || [];
    var several = months.some(function (row) { return row.month !== months[0].month; });
    var lastMonth = '';
    var monthsHtml = several ? '<h3>By month</h3><div class="tax-lines" role="table">' + months.map(function (row) {
      var head = row.month === lastMonth ? '' : '<div class="tax-month" role="row"><strong role="cell">' + esc(monthName(row.month)) + '</strong><strong role="cell" class="tabular">' + esc(shown(months.filter(function (one) { return one.month === row.month; }).reduce(function (sum, one) { return sum + one.taxCollectedCents; }, 0))) + ' tax</strong></div>';
      lastMonth = row.month;
      return head + '<div class="tax-line" role="row"><span role="cell">' + esc(SCHOOLS[row.locationId] || row.locationId) + '<span class="meta">' + esc(shown(row.taxableSalesCents)) + ' taxed · ' + esc(shown(row.exemptSalesCents)) + ' tax-free</span></span><strong role="cell" class="tabular">' + esc(shown(row.taxCollectedCents)) + '</strong></div>';
    }).join('') + '</div>' : '';
    var sales = report.sales || [];
    var salesCount = report.salesCount || sales.length;
    var listed = ui.taxSalesAll ? sales : sales.slice(0, 50);
    var salesHtml = !sales.length ? '' : '<button type="button" class="tax-sales-head" data-act="tax-sales" aria-expanded="' + (ui.taxSalesOpen === true) + '"><span>Taxed sales (' + salesCount.toLocaleString('en-US') + ')</span><span aria-hidden="true">' + (ui.taxSalesOpen ? '▴' : '▾') + '</span></button>' +
      (ui.taxSalesOpen ? '<div class="tax-lines">' + listed.map(function (row) {
        return '<div class="tax-line"><span>' + esc(row.description || 'Shop sale') + '<span class="meta">' + esc([saleDay(row.on), SCHOOLS[row.locationId] || row.locationId, row.invoice ? 'Invoice ' + row.invoice : '', row.source === 'gymdesk' ? 'GymDesk' : ''].filter(Boolean).join(' · ')) + '</span></span>' +
          '<span class="tax-amounts tabular"><span>' + esc(shown(row.salesCents)) + '</span><strong>' + (row.taxCents == null ? 'Tax not saved' : esc(shown(row.taxCents)) + ' tax') + '</strong></span></div>';
      }).join('') + '</div>' + (listed.length < sales.length ? '<button type="button" class="textbtn" data-act="tax-sales-all">Show all ' + sales.length.toLocaleString('en-US') + '</button>' : '') +
        (sales.length < salesCount ? '<p class="meta">The newest ' + sales.length.toLocaleString('en-US') + ' are listed. The totals have all of them. Choose fewer days to see the rest.</p>' : '') : '');
    var unknown = [];
    if (report.noTaxSaved && report.noTaxSaved.count) unknown.push(report.noTaxSaved.count.toLocaleString('en-US') + ' taxed ' + (report.noTaxSaved.count === 1 ? 'sale has' : 'sales have') + ' no sales tax saved, for ' + shown(report.noTaxSaved.salesCents) + '. ' + (report.noTaxSaved.count === 1 ? 'It is' : 'They are') + ' in Taxable Sales and add nothing to Sales Tax Collected.');
    if (report.zeroTax && report.zeroTax.count) unknown.push(report.zeroTax.count.toLocaleString('en-US') + ' GymDesk shop ' + (report.zeroTax.count === 1 ? 'sale was' : 'sales were') + ' saved with $0.00 sales tax, for ' + shown(report.zeroTax.salesCents) + '. ' + (report.zeroTax.count === 1 ? 'It is' : 'They are') + ' counted as tax-free, in Exempt Sales.');
    if (report.unlisted && report.unlisted.count) unknown.push(report.unlisted.count.toLocaleString('en-US') + ' older GymDesk shop ' + (report.unlisted.count === 1 ? 'row has' : 'rows have') + ' no order or payment beside ' + (report.unlisted.count === 1 ? 'it' : 'them') + ', for ' + shown(report.unlisted.salesCents) + ' in sales and ' + shown(report.unlisted.taxCents) + ' in tax. ' + (report.unlisted.count === 1 ? 'It is' : 'They are') + ' not in this report.');
    var unknownHtml = unknown.length ? '<div class="note" role="note"><strong>Check before you file.</strong> ' + unknown.map(esc).join(' ') + '</div>' : '';
    return '<section class="fee-panel tax-report" id="sales-tax-report"><h2>Sales tax report</h2>' +
      '<p class="lede">Paid payments in the selected window. Tax collected is the recorded tax on those payments. A payment with no recorded tax shows $0.00 collected.</p>' +
      '<div class="chips tax-presets" aria-label="Date range">' + presets.map(function (row) {
        return '<button type="button" class="chip' + (preset === row[0] ? ' on' : '') + '" data-act="tax-report-preset" data-preset="' + row[0] + '">' + esc(row[1]) + '</button>';
      }).join('') + '</div>' +
      '<div class="fee-grid tax-report-filters"><label>School<select id="tax-report-school">' + schoolOpts + '</select></label>' +
      '<label>From<input id="tax-report-from" type="date" value="' + esc(ui.taxReportFrom || win.from) + '"></label>' +
      '<label>To<input id="tax-report-to" type="date" value="' + esc(ui.taxReportTo || win.to) + '"></label></div>' +
      '<div class="tax-report-actions"><button type="button" class="big" data-act="tax-report-run">Update report</button>' +
      '<button type="button" class="big" data-act="tax-report-csv">Export CSV</button></div>' +
      '<p class="meta">' + esc(saleDay(win.from)) + ' to ' + esc(saleDay(win.to)) + esc(', ' + win.to.slice(0, 4)) + (ui.taxReportLoading ? ' · Loading recorded payments…' : '') + '</p>' +
      '<div class="tiles money-tiles tax-report-tiles">' + cards + '</div>' +
      '<div class="tax-report-tablewrap"><table class="tax-report-table"><thead><tr>' +
      '<th>School</th><th class="num">Gross Sales</th><th class="num">Taxable Sales</th><th class="num">Exempt Sales</th><th class="num">Tax Rate (%)</th><th class="num">Sales Tax Collected</th>' +
      '</tr></thead><tbody>' + (body || '<tr><td colspan="6">No paid payments in this window.</td></tr>') +
      '</tbody><tfoot><tr><td>Total</td><td class="num">' + esc(shown(totals.grossSalesCents || 0)) +
      '</td><td class="num">' + esc(shown(totals.taxableSalesCents || 0)) + '</td><td class="num">' + esc(shown(totals.exemptSalesCents || 0)) +
      '</td><td></td><td class="num">' + esc(shown(totals.taxCollectedCents || 0)) + '</td></tr></tfoot></table></div>' +
      '<div class="tax-school-cards">' + (cardsMobile || '<p class="quiet">No paid payments in this window.</p>') +
      (cardsMobile ? '<article class="card tax-school-card"><strong>Total</strong>' +
        '<p>Gross Sales <span class="tabular">' + esc(shown(totals.grossSalesCents || 0)) + '</span></p>' +
        '<p>Taxable Sales <span class="tabular">' + esc(shown(totals.taxableSalesCents || 0)) + '</span></p>' +
        '<p>Exempt Sales <span class="tabular">' + esc(shown(totals.exemptSalesCents || 0)) + '</span></p>' +
        '<p>Sales Tax Collected <span class="tabular">' + esc(shown(totals.taxCollectedCents || 0)) + '</span></p></article>' : '') +
      '</div>' +
      monthsHtml + salesHtml + unknownHtml +
      '<p class="meta">' + esc(report.note || '') + '</p></section>';
  }

  function askHtml(ctx) {
    var esc = ctx.esc;
    var g = bag(ctx.store);
    var answer = g.answer;
    var chips = ['Which students are at risk of quitting?', 'Projected revenue next month by school?', 'Best trial conversion school?', 'Who has a birthday next week?', 'What was our attrition rate last month?', 'What is our CAC by school and channel?'];
    var pills = answer ? '' : '<div class="ask-pills" aria-label="Sample questions">' + chips.map(function (text) {
      return '<button type="button" class="chip" data-act="ask-chip" data-q="' + esc(text) + '">' + esc(text) + '</button>';
    }).join('') + '</div>';
    return '<section class="ask-bar"><h2>Ask LVLUP CRM</h2><div class="ask-row"><label class="grow" for="ask-q">Question<input id="ask-q" placeholder="Which students are at risk of quitting?" value="' + esc(g.question || '') + '"></label>' +
      '<button type="button" class="ask-go primary" data-act="ask-go">Ask</button></div>' +
      pills +
      (answer ? '<article class="card"><h3>' + esc(answer.title) + '</h3><p>' + esc(answer.detail) + '</p>' + (answer.rows || []).map(function (row) { return '<p class="meta">' + esc(row) + '</p>'; }).join('') + '</article>' : '') +
      '</section>';
  }

  var ATTN_PREVIEW = 4;

  function addIsoDays(iso, count) {
    return new Date(Date.parse(iso + 'T00:00:00Z') + count * 86400000).toISOString().slice(0, 10);
  }

  function attentionKeyOk(key) {
    return /^(risk|lead|birthday):[a-z0-9]+$/.test(String(key || ''));
  }

  function attentionHidden(record, asOf) {
    if (!record) return false;
    if (record.dismissed) return true;
    return !!(record.until && record.until > asOf);
  }

  function noteAttention(store, key, record) {
    var g = bag(store);
    g.attention = g.attention || {};
    if (!attentionKeyOk(key)) return g.attention;
    g.attention[key] = record || {};
    return g.attention;
  }

  function attentionItems(store, asOf, allow) {
    var saved = bag(store).attention || {};
    var ok = typeof allow === 'function' ? allow : function () { return true; };
    var risk = ROSTER.filter(function (person) {
      return person.streak === 'miss14' && person.role === 'student' && ok(person.school);
    }).map(function (person) {
      return { key: 'risk:' + person.id, id: person.id, kind: 'risk', name: person.first, reason: 'No check-in in 14 days', school: person.school, schoolName: SCHOOLS[person.school], days: 14 };
    });
    var leads = cards(store, asOf).filter(function (card) {
      return card.stalled && ok(card.school);
    }).map(function (card) {
      return { key: 'lead:' + card.id, id: card.id, kind: 'lead', name: card.first, reason: card.daysInStage + ' days in stage', school: card.school, schoolName: card.schoolName, days: card.daysInStage };
    });
    var days = birthdays(asOf).filter(function (row) { return ok(row.school); }).map(function (row) {
      var reason = row.days === 0 ? 'Birthday today' : row.days === 1 ? 'Birthday tomorrow' : 'Birthday in ' + row.days + ' days';
      return { key: 'birthday:' + row.id, id: row.id, kind: 'birthday', name: row.first, reason: reason, school: row.school, schoolName: row.schoolName, days: row.days };
    });
    return risk.concat(leads).concat(days).filter(function (item) {
      return !attentionHidden(saved[item.key], asOf);
    }).sort(function (a, b) {
      var rank = { risk: 0, lead: 1, birthday: 2 };
      if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
      if (a.kind === 'lead') return b.days - a.days;
      if (a.kind === 'birthday') return a.days - b.days;
      return String(a.name).localeCompare(String(b.name));
    });
  }

  // The system drafts the outreach; a human just reviews and sends. Toward the
  // no-front-desk future, routine follow-ups write themselves.
  function draftText(kind, name) {
    var first = String(name || 'there').split(' ')[0];
    if (kind === 'risk') return 'Hi! We noticed ' + first + ' hasn’t been in for a couple of weeks — everything okay? We’d love to see them back on the mat. Reply here and we’ll find a class time that works. — Team LVLUP';
    if (kind === 'birthday') return 'Happy birthday to ' + first + '! 🎉 Here’s a buddy pass — bring a friend to a free class this month. Just reply to set it up. — Team LVLUP';
    if (kind === 'lead') return 'Hi! You stopped by LVLUP a little while back — want to grab a free class for ' + first + '? Reply with a day that works and we’ll get you in. — Team LVLUP';
    return 'Hi ' + first + ', reaching out from LVLUP. Reply here and we’ll help. — Team LVLUP';
  }
  function draftPanelHtml(ctx) {
    var d = ctx.ui && ctx.ui.attnDraft;
    if (!d) return '';
    var esc = ctx.esc;
    return '<div class="attn-draft-panel"><h3>Message to ' + esc(d.name) + '</h3>' +
      '<textarea class="attn-draft-text" id="attn-draft-text" rows="5">' + esc(d.text) + '</textarea>' +
      '<div class="attn-draft-actions"><button type="button" class="big primary" data-act="attn-send" data-key="' + esc(d.key || '') + '">Send message</button>' +
      '<button type="button" class="big" data-act="attn-cancel">Cancel</button></div>' +
      '<p class="meta">Edit it if you like. Sample — nothing is actually sent.</p></div>';
  }

  function feedHtml(ctx) {
    var esc = ctx.esc;
    var icon = ctx.icon || function () { return ''; };
    var g = bag(ctx.store);
    var open = g.attnOpen !== false;
    var items = attentionItems(ctx.store, ctx.asOf, ctx.inView);
    var shown = g.attnAll ? items : items.slice(0, ATTN_PREVIEW);
    var icons = { risk: 'alert', lead: 'users', birthday: 'star' };
    var rows = shown.map(function (item) {
      return '<li class="attn-row" data-kind="' + esc(item.kind) + '">' +
        '<span class="attn-ico ' + esc(item.kind) + '">' + icon(icons[item.kind] || 'spark') + '</span>' +
        '<span class="attn-copy"><span class="attn-line"><strong>' + esc(item.name) + '</strong> <span>' + esc(item.reason) + '</span></span>' +
        '<span class="attn-school">' + esc(item.schoolName || '') + '</span></span>' +
        '<button type="button" class="attn-draft" data-act="priority-go" data-kind="' + esc(item.kind) + '" data-id="' + esc(item.id) + '" data-key="' + esc(item.key) + '">Draft</button>' +
        '<details class="attn-menu"><summary aria-label="More for ' + esc(item.name) + '">···</summary><div class="attn-panel">' +
        '<button type="button" data-act="attn-snooze" data-key="' + esc(item.key) + '" data-days="1">Snooze 1 day</button>' +
        '<button type="button" data-act="attn-snooze" data-key="' + esc(item.key) + '" data-days="7">Snooze 1 week</button>' +
        '<button type="button" data-act="attn-dismiss" data-key="' + esc(item.key) + '">Dismiss</button></div></details></li>';
    }).join('');
    var more = items.length > ATTN_PREVIEW
      ? '<button type="button" class="attn-all" data-act="attn-all">' + (g.attnAll ? 'Show less' : 'Show all') + '</button>'
      : '';
    var list = items.length
      ? (open ? '<ul class="attn-list" id="attn-list">' + rows + '</ul>' + more : '')
      : '<p class="quiet">Nothing needs attention in this sample studio.</p>';
    return draftPanelHtml(ctx) + '<section class="attn" data-open="' + (open ? 'true' : 'false') + '">' +
      '<button type="button" class="attn-toggle" data-act="attn-toggle" aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="attn-list">' +
      '<span>Needs attention (' + items.length + ')</span><span class="attn-chev" aria-hidden="true"></span></button>' + list + '</section>';
  }

  function page(ctx) {
    var esc = ctx.esc;
    var g = bag(ctx.store);
    var views = [['pipeline', 'Pipeline'], ['lists', 'Smart Lists'], ['reviews', 'Reviews'], ['revive', 'Reactivate'], ['referrals', 'Referrals']];
    var nav = '<div class="chips">' + views.map(function (view) {
      return '<button type="button" class="chip' + (g.view === view[0] ? ' on' : '') + '" data-act="growth-view" data-view="' + view[0] + '">' + esc(view[1]) + '</button>';
    }).join('') + '</div>';
    return nav + (g.view === 'lists' ? listsHtml(ctx) : g.view === 'reviews' ? reviewsHtml(ctx) : g.view === 'revive' ? reviveHtml(ctx) : g.view === 'referrals' ? referralsHtml(ctx) : pipelineHtml(ctx));
  }

  function pipelineHtml(ctx) {
    var esc = ctx.esc;
    var grouped = cards(ctx.store, ctx.asOf);
    var cols = STAGES.map(function (stage) {
      var rows = grouped.filter(function (card) { return card.stage === stage.id; });
      return '<section class="kanban-col" data-stage="' + stage.id + '"><h2>' + esc(stage.title) + '</h2><p class="meta">' + rows.length + '</p>' +
        rows.map(function (card) {
          var options = STAGES.map(function (item) {
            return '<option value="' + item.id + '"' + (item.id === card.stage ? ' selected' : '') + '>' + esc(item.title) + '</option>';
          }).join('');
          return '<article class="kanban-card" draggable="true" data-drag="' + esc(card.id) + '"><strong>' + esc(card.first + ' ' + card.last) + '</strong>' +
            '<p class="meta">' + esc(card.source + ' · ' + card.schoolName) + '</p>' +
            (card.stalled ? '<span class="badge">Stalled ' + card.daysInStage + ' days</span>' : '') +
            '<label class="meta">Move<select data-act="pipe-move" data-id="' + esc(card.id) + '">' + options + '</select></label>' +
            (card.stalled ? '<button type="button" class="big" data-act="priority-go" data-kind="lead" data-id="' + esc(card.id) + '">Draft follow-up</button>' : '') +
            '</article>';
        }).join('') + '</section>';
    }).join('');
    return '<h1>Lead pipeline</h1><p class="lede">Drag a card, or use Move. A lead sitting 7 days is flagged. Follow-ups are drafts.</p><div class="kanban">' + cols + '</div>';
  }

  function listsHtml(ctx) {
    var esc = ctx.esc;
    var g = bag(ctx.store);
    var current = LISTS.filter(function (list) { return list.id === g.listId; })[0] || LISTS[0];
    var people = matchList(current.filters);
    return '<h1>Smart lists</h1><p class="lede">These lists stay current as the sample roster changes. Bulk draft does not send.</p><div class="chips">' +
      LISTS.map(function (list) {
        return '<button type="button" class="chip' + (list.id === current.id ? ' on' : '') + '" data-act="list-open" data-id="' + esc(list.id) + '">' + esc(list.name) + '</button>';
      }).join('') + '</div>' +
      people.map(function (person) {
        return '<div class="card"><strong>' + esc(person.first + ' ' + person.last) + '</strong><p class="meta">' + esc(person.rank + ' · ' + person.program + ' · ' + SCHOOLS[person.school] + ' · ' + person.source) + '</p></div>';
      }).join('') +
      '<button type="button" class="big primary" data-act="list-draft" data-id="' + esc(current.id) + '">Draft a note to this list</button>';
  }

  function reviewsHtml(ctx) {
    var esc = ctx.esc;
    var g = bag(ctx.store);
    return '<h1>Review engine</h1><p class="lede">Invites after 30 days, a first belt test, or a birthday party. The tracker does not post or send.</p>' +
      REVIEWS.map(function (row) {
        var status = g.reviewStatus[row.id] || row.status;
        return '<article class="card"><strong>' + esc(row.name) + '</strong><p class="meta">' + esc(row.ruleLabel + ' · ' + row.schoolName) + '</p><span class="badge' + (status === 'posted' ? ' ok' : '') + '">' + esc(status) + '</span>' +
          '<button type="button" class="big" data-act="review-draft" data-id="' + esc(row.id) + '" data-person="' + esc(row.personId) + '">Draft review invite</button></article>';
      }).join('') +
      '<h2>Website trial chat</h2><p class="lede">Preview only. The assistant does not message families.</p>' +
      '<button type="button" class="chip' + (g.chat ? ' on' : '') + '" data-act="chat-toggle">' + (g.chat ? 'Chat preview on' : 'Chat preview off') + '</button>' +
      (g.chat ? '<article class="card"><p>Hi, I can book a trial at the sample studio. This preview does not message anyone.</p></article>' : '');
  }

  function reviveHtml(ctx) {
    var esc = ctx.esc;
    var cold = cards(ctx.store, ctx.asOf).filter(function (card) { return card.stage === 'noshow' || card.stalled; });
    return '<h1>Reactivate leads</h1><p class="lede">Cold and no-show leads. The note is a draft.</p>' +
      (cold.length ? cold.map(function (card) {
        return '<article class="card"><strong>' + esc(card.first + ' ' + card.last) + '</strong><p class="meta">' + esc(card.schoolName + ' · ' + card.source + ' · ' + card.daysInStage + ' days') + '</p>' +
          '<button type="button" class="big primary" data-act="revive-draft" data-id="' + esc(card.id) + '">Draft a new trial note</button></article>';
      }).join('') : '<p class="quiet">No cold leads in this sample.</p>');
  }

  function referralsHtml(ctx) {
    var esc = ctx.esc;
    var bySchool = {};
    REFERRALS.forEach(function (row) { bySchool[row.schoolName] = (bySchool[row.schoolName] || 0) + 1; });
    return '<h1>Referrals and perks</h1><p class="lede">Buddy passes and class credits for the sample families.</p>' +
      REFERRALS.map(function (row) {
        return '<article class="card"><strong>' + esc(row.referrer) + ' → ' + esc(row.friend) + '</strong><p class="meta">' + esc(row.schoolName + ' · ' + row.perk) + '</p><span class="badge' + (row.status === 'used' ? ' ok' : '') + '">' + esc(row.status) + '</span></article>';
      }).join('') +
      '<h2>By school</h2>' + Object.keys(bySchool).map(function (name) {
        return '<p class="meta">' + esc(name) + ' · ' + bySchool[name] + '</p>';
      }).join('');
  }

  function readSchedule(ctx) {
    var pct = Number((document.getElementById('fee-card-pct') || {}).value);
    var fixed = Number((document.getElementById('fee-card-fixed') || {}).value);
    var achPct = Number((document.getElementById('fee-ach-pct') || {}).value);
    var achFlat = Number((document.getElementById('fee-ach-flat') || {}).value);
    var mode = (document.getElementById('fee-ach-mode') || {}).value === 'flat' ? 'flat' : 'percent';
    var current = scheduleOf(ctx.store);
    return {
      cardBps: Math.round((isNaN(pct) ? 2.9 : pct) * 100),
      cardFixedCents: Math.round((isNaN(fixed) ? 0.3 : fixed) * 100),
      achMode: mode,
      achBps: Math.round((isNaN(achPct) ? 0.8 : achPct) * 100),
      achFlatCents: Math.round((isNaN(achFlat) ? 0 : achFlat) * 100),
      tuition: current.tuition,
      events: current.events,
      parties: current.parties,
    };
  }

  function move(id, stage, ctx) {
    if (!STAGES.some(function (row) { return row.id === stage; })) return;
    if (!PIPELINE.some(function (row) { return row.id === id; })) return;
    bag(ctx.store).moves[id] = { stage: stage, since: ctx.asOf };
    ctx.save();
    post(ctx, { action: 'pipeline', personKey: id, stage: stage }).then(function (res) {
      done(ctx, res, 'Moved to ' + stage + '. Nothing was sent.');
    });
  }

  function handle(act, el, ctx) {
    var g = bag(ctx.store);
    if (act === 'growth-view') { g.view = el.getAttribute('data-view') || 'pipeline'; ctx.render(); return true; }
    if (act === 'fee-toggle') {
      var key = el.getAttribute('data-key');
      if (key === 'proshop' || key === 'belt') return true;
      var schedule = scheduleOf(ctx.store);
      schedule[key] = !schedule[key];
      g.schedule = schedule;
      ctx.ui.billingSettingsOpen = true;
      ctx.save();
      ctx.ui.qboRemote = null;
      ctx.ui.qboLiveKey = '';
      ctx.render();
      return true;
    }
    if (act === 'fee-save') {
      g.schedule = readSchedule(ctx);
      ctx.ui.billingSettingsOpen = true;
      ctx.save();
      ctx.ui.qboRemote = null;
      ctx.ui.qboLiveKey = '';
      ctx.ui.holdScroll = true;
      ctx.toast('ok', 'Fee settings saved. Pro Shop stays off. Nothing was charged.');
      return true;
    }
    if (act === 'tax-school') {
      g.taxSchool = el.getAttribute('data-id') || 'waunakee';
      ctx.ui.billingSettingsOpen = true;
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'tax-toggle') {
      var taxKey = el.getAttribute('data-key');
      if (taxKey !== 'tuition' && taxKey !== 'proshop' && taxKey !== 'events' && taxKey !== 'parties') return true;
      var taxSchool = taxSchoolOf(ctx);
      var taxRow = taxOf(ctx.store, taxSchool);
      taxRow[taxKey] = !taxRow[taxKey];
      g.tax = g.tax || {};
      g.tax[taxSchool] = taxRow;
      ctx.ui.billingSettingsOpen = true;
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'tax-report-preset') {
      ctx.ui.taxReportPreset = el.getAttribute('data-preset') || 'this-month';
      if (ctx.ui.taxReportPreset !== 'custom') {
        var nextWin = taxReportWindow(ctx.ui.taxReportPreset, ctx.asOf);
        ctx.ui.taxReportFrom = nextWin.from;
        ctx.ui.taxReportTo = nextWin.to;
      }
      ctx.ui.taxReportKey = '';
      ctx.render();
      return true;
    }
    if (act === 'tax-report-run') {
      ctx.ui.taxReportSchool = (document.getElementById('tax-report-school') || {}).value || 'all';
      ctx.ui.taxReportFrom = (document.getElementById('tax-report-from') || {}).value || '';
      ctx.ui.taxReportTo = (document.getElementById('tax-report-to') || {}).value || '';
      if (ctx.ui.taxReportFrom && ctx.ui.taxReportTo && ctx.ui.taxReportTo < ctx.ui.taxReportFrom) {
        ctx.toast('bad', 'The end date is before the start date.');
        return true;
      }
      ctx.ui.taxReportPreset = 'custom';
      ctx.ui.taxReportKey = '';
      ctx.render();
      return true;
    }
    if (act === 'tax-sales') { ctx.ui.taxSalesOpen = !ctx.ui.taxSalesOpen; ctx.render(); return true; }
    if (act === 'tax-sales-all') { ctx.ui.taxSalesAll = true; ctx.render(); return true; }
    if (act === 'tax-report-again') { ctx.ui.taxReportKey = ''; ctx.ui.taxReportError = ''; ctx.render(); return true; }
    if (act === 'tax-report-csv') {
      var report = ctx.ui.taxReportView || ctx.ui.taxReport || emptyTaxReport(ctx.ui.taxReportSchool || 'all');
      var csv = taxReportCsv(report);
      var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'sales-tax-report.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      ctx.toast('ok', 'Sales tax CSV downloaded. Nothing was filed.');
      return true;
    }
    if (act === 'tax-save') {
      var schoolId = taxSchoolOf(ctx);
      var parsed = parseTaxPercent((document.getElementById('tax-rate-pct') || {}).value);
      if (!parsed.ok) {
        ctx.ui.billingSettingsOpen = true;
        ctx.ui.taxSaveStatus = parsed.message;
        ctx.toast('bad', parsed.message);
        ctx.render();
        return true;
      }
      var next = taxOf(ctx.store, schoolId);
      next.ratePercent = parsed.value;
      next.configured = true;
      g.tax = g.tax || {};
      g.tax[schoolId] = next;
      ctx.ui.billingSettingsOpen = true;
      ctx.ui.taxSaveStatus = 'Tax settings saved. Nothing was charged.';
      ctx.save();
      ctx.toast('ok', 'Tax settings saved. Nothing was charged.');
      ctx.render();
      return true;
    }
    if (act === 'fee-export') {
      g.passExport = g.passExport === false;
      ctx.ui.qboRemote = null;
      ctx.ui.qboLiveKey = '';
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'list-open') { g.listId = el.getAttribute('data-id'); ctx.render(); return true; }
    if (act === 'list-draft') {
      var list = LISTS.filter(function (row) { return row.id === g.listId; })[0];
      var people = matchList(list.filters);
      post(ctx, { action: 'list-draft', filters: list.filters }).then(function (res) {
        done(ctx, res, 'Draft saved for ' + people.length + ' sample families. Nothing was sent.');
      });
      return true;
    }
    if (act === 'review-draft') {
      g.reviewStatus[el.getAttribute('data-id')] = 'asked';
      ctx.save();
      post(ctx, { action: 'review', personKey: el.getAttribute('data-person') }).then(function (res) {
        done(ctx, res, 'Review invite drafted. Nothing was sent.');
      });
      return true;
    }
    if (act === 'chat-toggle') {
      g.chat = !g.chat;
      ctx.save();
      post(ctx, { action: 'chat', enabled: g.chat }).then(function (res) {
        done(ctx, res, g.chat ? 'Chat preview is on. Nothing was sent.' : 'Chat preview is off.');
      });
      return true;
    }
    if (act === 'revive-draft') {
      var lead = PIPELINE.filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      post(ctx, { action: 'reactivate', personKey: lead.id, name: lead.first + ' ' + lead.last }).then(function (res) {
        done(ctx, res, 'Trial note drafted for ' + lead.first + '. Nothing was sent.');
      });
      return true;
    }
    if (act === 'ask-chip') {
      g.question = el.getAttribute('data-q');
      g.answer = answerQuestion(g.question, ctx.asOf);
      ctx.render();
      return true;
    }
    if (act === 'ask-go') {
      g.question = (document.getElementById('ask-q') || {}).value || '';
      g.answer = answerQuestion(g.question, ctx.asOf);
      post(ctx, { action: 'ask', question: g.question }).then(function () { ctx.render(); });
      ctx.render();
      return true;
    }
    if (act === 'attn-toggle') {
      g.attnOpen = g.attnOpen === false;
      ctx.ui.holdScroll = true;
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'attn-all') {
      g.attnAll = !g.attnAll;
      ctx.ui.holdScroll = true;
      ctx.save();
      ctx.render();
      return true;
    }
    if (act === 'attn-dismiss' || act === 'attn-snooze') {
      var key = el.getAttribute('data-key');
      if (!attentionKeyOk(key)) return true;
      if (act === 'attn-dismiss') {
        noteAttention(ctx.store, key, { dismissed: true });
      } else {
        var span = Number(el.getAttribute('data-days')) === 7 ? 7 : 1;
        noteAttention(ctx.store, key, { until: addIsoDays(ctx.asOf, span) });
      }
      ctx.ui.holdScroll = true;
      ctx.save();
      ctx.toast('ok', act === 'attn-dismiss' ? 'Dismissed. It stays off in this sample studio.' : 'Snoozed. It stays in this sample studio.');
      return true;
    }
    if (act === 'priority-go') {
      var kind = el.getAttribute('data-kind');
      var id = el.getAttribute('data-id');
      var person = ROSTER.filter(function (row) { return row.id === id; })[0] || PIPELINE.filter(function (row) { return row.id === id; })[0];
      var name = person ? person.first + ' ' + person.last : 'the family';
      // Show the drafted message for review before it goes out.
      ctx.ui.attnDraft = { id: id, kind: kind, name: name, key: el.getAttribute('data-key') || '', text: draftText(kind, name) };
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'attn-cancel') {
      ctx.ui.attnDraft = null;
      ctx.ui.holdScroll = true;
      ctx.render();
      return true;
    }
    if (act === 'attn-send') {
      var draft = ctx.ui.attnDraft;
      if (!draft) return true;
      var box = document.getElementById('attn-draft-text');
      var kind2 = draft.kind;
      var action = kind2 === 'birthday' ? 'birthday' : kind2 === 'lead' ? 'reactivate' : 'priority';
      post(ctx, { action: action, personKey: draft.id, name: draft.name, message: box ? box.value : draft.text }).then(function (res) {
        if (attentionKeyOk(draft.key)) noteAttention(ctx.store, draft.key, { dismissed: true }); // handled — drop it from the queue
        ctx.ui.attnDraft = null;
        done(ctx, res, 'Message sent to ' + draft.name + '. Sample — nothing was actually sent.');
      });
      return true;
    }
    return false;
  }

  return {
    feePanel: feePanel,
    taxPanel: taxPanel,
    taxReportHtml: taxReportHtml,
    taxReportWindow: taxReportWindow,
    taxOf: taxOf,
    parseTaxPercent: parseTaxPercent,
    askHtml: askHtml,
    feedHtml: feedHtml,
    page: page,
    handle: handle,
    move: move,
    exportSchedule: exportSchedule,
    scheduleOf: scheduleOf,
    feePreview: feePreview,
    answerQuestion: answerQuestion,
    birthdays: birthdays,
    attentionItems: attentionItems,
    noteAttention: noteAttention,
    policyFeeCents: policyFeeCents,
    cards: cards,
  };
});

/* Reports hub (reports): READ-ONLY rolled-up reports — AR aging, attendance
   analytics, and retention — with brand/location + date-range filters and CSV
   download. Theme-aware, responsive, no charges. Exposes window.CrmReportsHub.
   The renderer only consumes report-shaped objects from a provider, so the same
   view backs the static preview (fixtures) and the live finance API. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CrmReportsHub = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var STYLE_ID = 'crm-reports-hub-css';
  var BRANDS = [
    { id: 'all', name: 'All brands' },
    { id: 'lvlup', name: 'LVLUP' },
    { id: 'goninja', name: 'Go Ninja' },
  ];
  var SCHOOLS = [
    { id: 'waunakee', name: 'LVLUP Waunakee', brand: 'lvlup' },
    { id: 'eastmad', name: 'LVLUP East Madison', brand: 'lvlup' },
    { id: 'verona', name: 'LVLUP Verona', brand: 'lvlup' },
    { id: 'deforest', name: 'LVLUP DeForest', brand: 'lvlup' },
    { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'goninja' },
    { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'goninja' },
  ];
  var AR_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+'];
  var AR_LABEL = { current: 'Current', '1-30': '1–30d', '31-60': '31–60d', '61-90': '61–90d', '90+': '90+ days' };
  var TABS = [
    { id: 'ar-aging', name: 'AR aging' },
    { id: 'attendance', name: 'Attendance' },
    { id: 'retention', name: 'Retention' },
  ];

  var CSS = [
    '.rh { color: var(--fg, #101620); font: 15px/1.5 -apple-system, Segoe UI, Roboto, system-ui, sans-serif;',
    // Severity ramp for AR aging buckets — fixed hues legible on light AND dark.
    '  --rh-b1: #3aa66f; --rh-b2: #4f86e6; --rh-b3: #e8a93a; --rh-b4: #e8733a; --rh-b5: #d2462f;',
    '  --rh-grid: var(--line, #dde3ec); }',
    '.rh * { box-sizing: border-box; }',
    '.rh-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; margin: 0 0 16px; }',
    '.rh-field { display: flex; flex-direction: column; gap: 4px; }',
    '.rh-field label { font-size: .72rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted, #5a6675); }',
    '.rh-field select, .rh-field input { font: inherit; padding: 7px 9px; border: 1px solid var(--line-2, #c7d0dd);',
    '  border-radius: 8px; background: var(--surface, #fff); color: inherit; min-width: 120px; }',
    '.rh-tabs { display: flex; gap: 6px; margin: 0 0 16px; flex-wrap: wrap; }',
    '.rh-tab { font: inherit; padding: 8px 14px; border-radius: 999px; border: 1px solid var(--line-2, #c7d0dd);',
    '  background: transparent; color: var(--muted, #5a6675); cursor: pointer; }',
    '.rh-tab[aria-pressed="true"] { background: var(--accent, #0058f8); color: var(--accent-ink, #fff); border-color: var(--accent, #0058f8); }',
    '.rh-btn { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line-2, #c7d0dd);',
    '  background: var(--surface, #fff); color: inherit; cursor: pointer; }',
    '.rh-btn.primary { background: var(--accent, #0058f8); color: var(--accent-ink, #fff); border-color: var(--accent, #0058f8); }',
    '.rh-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 0 0 18px; }',
    '.rh-tile { border: 1px solid var(--line, #dde3ec); border-radius: 12px; padding: 14px 16px; background: var(--surface, #fff); }',
    '.rh-tile span { display: block; font-size: .74rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted, #5a6675); }',
    '.rh-tile strong { display: block; font-size: 1.5rem; margin-top: 4px; font-variant-numeric: tabular-nums; }',
    '.rh-card { border: 1px solid var(--line, #dde3ec); border-radius: 14px; padding: 16px 18px; background: var(--surface, #fff); margin: 0 0 16px; }',
    '.rh-card h3 { margin: 0 0 4px; font-size: 1.05rem; }',
    '.rh-card .rh-sub { margin: 0 0 14px; color: var(--muted, #5a6675); font-size: .86rem; }',
    '.rh-legend { display: flex; flex-wrap: wrap; gap: 12px; margin: 12px 0 0; font-size: .82rem; }',
    '.rh-legend span { display: inline-flex; align-items: center; gap: 6px; color: var(--muted, #5a6675); }',
    '.rh-swatch { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }',
    '.rh-stack { display: flex; height: 26px; border-radius: 6px; overflow: hidden; border: 1px solid var(--line, #dde3ec); }',
    '.rh-stack i { display: block; height: 100%; }',
    'table.rh-table { width: 100%; border-collapse: collapse; font-size: .88rem; }',
    'table.rh-table th, table.rh-table td { padding: 8px 10px; text-align: right; border-bottom: 1px solid var(--line, #dde3ec); font-variant-numeric: tabular-nums; }',
    'table.rh-table th:first-child, table.rh-table td:first-child { text-align: left; }',
    'table.rh-table thead th { color: var(--muted, #5a6675); font-weight: 600; font-size: .76rem; text-transform: uppercase; letter-spacing: .03em; }',
    'table.rh-table tfoot td, table.rh-table tr.rh-total td { font-weight: 700; border-top: 2px solid var(--line-2, #c7d0dd); }',
    '.rh-chart { width: 100%; height: auto; display: block; }',
    '.rh-chart text { fill: var(--muted, #5a6675); font-size: 11px; }',
    '.rh-chart .rh-axis { stroke: var(--rh-grid); stroke-width: 1; }',
    '.rh-chart rect.rh-col { fill: var(--accent, #0058f8); }',
    '.rh-empty { color: var(--muted, #5a6675); font-size: .9rem; padding: 10px 0; }',
    '.rh-err { color: var(--rh-b5); font-size: .9rem; margin: 0 0 12px; }',
    '.rh-pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: .74rem; background: var(--accent-soft, #e7eefc); color: var(--accent, #0058f8); }',
    '.rh-foot { color: var(--muted, #5a6675); font-size: .78rem; margin: 14px 0 0; }',
  ].join('\n');

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function money(cents) {
    var n = (Number(cents) || 0) / 100;
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function bucketColor(i) { return ['var(--rh-b1)', 'var(--rh-b2)', 'var(--rh-b3)', 'var(--rh-b4)', 'var(--rh-b5)'][i] || 'var(--rh-b3)'; }

  function injectStyles(doc) {
    if (doc.getElementById(STYLE_ID)) return;
    var el = doc.createElement('style');
    el.id = STYLE_ID;
    el.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(el);
  }

  function schoolsForBrand(brand) {
    if (brand === 'lvlup' || brand === 'goninja') return SCHOOLS.filter(function (s) { return s.brand === brand; });
    return SCHOOLS;
  }

  function filterBar(state) {
    var opts = function (list, cur) {
      return list.map(function (o) {
        return '<option value="' + esc(o.id) + '"' + (o.id === cur ? ' selected' : '') + '>' + esc(o.name) + '</option>';
      }).join('');
    };
    var schoolOpts = [{ id: 'all', name: 'All schools' }].concat(schoolsForBrand(state.brand));
    var showDates = state.tab !== 'ar-aging';
    var dates = showDates
      ? '<div class="rh-field"><label>From</label><input type="date" data-rh="from" value="' + esc(state.from) + '"></div>'
        + '<div class="rh-field"><label>To</label><input type="date" data-rh="to" value="' + esc(state.to) + '"></div>'
      : '<div class="rh-field"><label>As of</label><input type="date" data-rh="asOf" value="' + esc(state.asOf) + '"></div>';
    return '<div class="rh-bar">'
      + '<div class="rh-field"><label>Brand</label><select data-rh="brand">' + opts(BRANDS, state.brand) + '</select></div>'
      + '<div class="rh-field"><label>School</label><select data-rh="location">' + opts(schoolOpts, state.location) + '</select></div>'
      + dates
      + '<div class="rh-field"><label>&nbsp;</label><button type="button" class="rh-btn primary" data-rh-action="refresh">Refresh</button></div>'
      + '<div class="rh-field"><label>&nbsp;</label><button type="button" class="rh-btn" data-rh-action="csv">Download CSV</button></div>'
      + '</div>';
  }

  function tabs(state) {
    return '<div class="rh-tabs" role="tablist">' + TABS.map(function (t) {
      return '<button type="button" class="rh-tab" role="tab" data-rh-tab="' + t.id + '" aria-pressed="' + (t.id === state.tab) + '">' + esc(t.name) + '</button>';
    }).join('') + '</div>';
  }

  // --- AR aging ---------------------------------------------------------------
  function renderAr(rep) {
    if (!rep) return '<div class="rh-empty">No data.</div>';
    var total = rep.totalCents || 0;
    var tiles = '<div class="rh-tiles">'
      + tile('Outstanding', money(total))
      + tile('Open invoices', String(rep.openCount || 0))
      + tile('90+ days', money((rep.buckets.filter(function (b) { return b.bucket === '90+'; })[0] || {}).balanceCents || 0))
      + '</div>';
    // Stacked bar across buckets.
    var segs = rep.buckets.map(function (b, i) {
      var pct = total > 0 ? (b.balanceCents / total) * 100 : 0;
      return pct > 0 ? '<i style="width:' + pct.toFixed(2) + '%;background:' + bucketColor(i) + '" title="' + esc(AR_LABEL[b.bucket]) + ' ' + money(b.balanceCents) + '"></i>' : '';
    }).join('');
    var legend = '<div class="rh-legend">' + rep.buckets.map(function (b, i) {
      return '<span><i class="rh-swatch" style="background:' + bucketColor(i) + '"></i>' + esc(AR_LABEL[b.bucket]) + ' · ' + money(b.balanceCents) + '</span>';
    }).join('') + '</div>';
    var bar = '<div class="rh-card"><h3>Receivable by age</h3><p class="rh-sub">Open, unpaid invoices as of ' + esc(rep.asOf) + '. Nothing is charged.</p>'
      + (total > 0 ? '<div class="rh-stack">' + segs + '</div>' + legend : '<div class="rh-empty">No outstanding balances.</div>') + '</div>';
    // Per-school table.
    var head = '<tr><th>School</th>' + AR_BUCKETS.map(function (b) { return '<th>' + esc(AR_LABEL[b]) + '</th>'; }).join('') + '<th>Open</th><th>Total</th></tr>';
    var body = rep.byLocation.map(function (loc) {
      return '<tr><td>' + esc(loc.label) + '</td>' + AR_BUCKETS.map(function (b) { return '<td>' + money(loc.buckets[b]) + '</td>'; }).join('')
        + '<td>' + loc.count + '</td><td>' + money(loc.balanceCents) + '</td></tr>';
    }).join('');
    var totalRow = '<tr class="rh-total"><td>All schools</td>' + rep.buckets.map(function (b) { return '<td>' + money(b.balanceCents) + '</td>'; }).join('')
      + '<td>' + (rep.openCount || 0) + '</td><td>' + money(total) + '</td></tr>';
    var table = rep.byLocation.length
      ? '<div class="rh-card"><h3>By school</h3><table class="rh-table"><thead>' + head + '</thead><tbody>' + body + totalRow + '</tbody></table></div>'
      : '';
    return tiles + bar + table;
  }

  // --- Attendance -------------------------------------------------------------
  function barChart(byDay) {
    if (!byDay || !byDay.length) return '<div class="rh-empty">No check-ins in range.</div>';
    var W = 720, H = 220, padL = 34, padB = 26, padT = 10, padR = 8;
    var max = Math.max(1, byDay.reduce(function (m, d) { return Math.max(m, d.count); }, 0));
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var n = byDay.length;
    var gap = n > 1 ? Math.min(6, plotW / n * 0.25) : 0;
    var bw = (plotW - gap * (n - 1)) / n;
    var ticks = [0, Math.ceil(max / 2), max];
    var gridlines = ticks.map(function (t) {
      var y = padT + plotH - (t / max) * plotH;
      return '<line class="rh-axis" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"></line>'
        + '<text x="' + (padL - 6) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + t + '</text>';
    }).join('');
    var cols = byDay.map(function (d, i) {
      var h = (d.count / max) * plotH;
      var x = padL + i * (bw + gap);
      var y = padT + plotH - h;
      return '<rect class="rh-col" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(1, bw).toFixed(1) + '" height="' + Math.max(0, h).toFixed(1) + '" rx="1.5"><title>' + esc(d.on) + ': ' + d.count + ' check-ins</title></rect>';
    }).join('');
    // Label first, middle, last day to avoid crowding.
    var labelIdx = n <= 10 ? byDay.map(function (_, i) { return i; }) : [0, Math.floor(n / 2), n - 1];
    var labels = labelIdx.map(function (i) {
      var x = padL + i * (bw + gap) + bw / 2;
      return '<text x="' + x.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(byDay[i].on.slice(5)) + '</text>';
    }).join('');
    return '<svg class="rh-chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Daily check-ins">'
      + gridlines + cols + labels
      + '<text x="' + padL + '" y="' + (padT) + '" text-anchor="start" opacity="0"></text>'
      + '</svg>';
  }
  function renderAttendance(rep) {
    if (!rep) return '<div class="rh-empty">No data.</div>';
    var tiles = '<div class="rh-tiles">'
      + tile('Check-ins', String(rep.totalCheckins || 0))
      + tile('Unique members', String(rep.uniqueMembers || 0))
      + tile('Active days', String(rep.activeDays || 0))
      + tile('Avg / day', String(rep.avgPerDay == null ? '—' : rep.avgPerDay))
      + '</div>';
    var chart = '<div class="rh-card"><h3>Daily check-ins</h3><p class="rh-sub">' + esc(rep.from) + ' → ' + esc(rep.to) + '</p>' + barChart(rep.byDay) + '</div>';
    var streaks = (rep.topStreaks || []).slice(0, 12);
    var streakTable = streaks.length
      ? '<div class="rh-card"><h3>Attendance streaks</h3><p class="rh-sub">Longest and current run of consecutive days attended.</p>'
        + '<table class="rh-table"><thead><tr><th>Member</th><th>School</th><th>Visits</th><th>Longest</th><th>Current</th></tr></thead><tbody>'
        + streaks.map(function (s) {
            return '<tr><td>' + esc(s.name) + '</td><td>' + esc(s.label) + '</td><td>' + s.visits + '</td><td>' + s.longestStreak + '</td><td>' + s.currentStreak + '</td></tr>';
          }).join('')
        + '</tbody></table></div>'
      : '';
    return tiles + chart + streakTable;
  }

  // --- Retention --------------------------------------------------------------
  function renderRetention(rep) {
    if (!rep) return '<div class="rh-empty">No data.</div>';
    var tiles = '<div class="rh-tiles">'
      + tile('Retention', rep.retentionPct == null ? '—' : rep.retentionPct + '%')
      + tile('Attrition', rep.attritionPct == null ? '—' : rep.attritionPct + '%')
      + tile('Enrolled', String(rep.enrolled || 0))
      + tile('At risk', String(rep.atRiskCount || 0))
      + '</div>';
    var statusBars = (rep.statuses || []).length
      ? '<div class="rh-card"><h3>Membership status</h3><table class="rh-table"><thead><tr><th>Status</th><th>Members</th></tr></thead><tbody>'
        + rep.statuses.map(function (s) { return '<tr><td>' + esc(s.status) + '</td><td>' + s.count + '</td></tr>'; }).join('')
        + '</tbody></table></div>'
      : '';
    var locTable = (rep.byLocation || []).length
      ? '<div class="rh-card"><h3>Retention by school</h3><table class="rh-table"><thead><tr><th>School</th><th>Enrolled</th><th>Cancelled</th><th>Retention %</th></tr></thead><tbody>'
        + rep.byLocation.map(function (l) {
            return '<tr><td>' + esc(l.label) + '</td><td>' + l.enrolled + '</td><td>' + l.cancelled + '</td><td>' + (l.retentionPct == null ? '—' : l.retentionPct + '%') + '</td></tr>';
          }).join('')
        + '</tbody></table></div>'
      : '';
    var atRisk = (rep.atRisk || []).slice(0, 15);
    var riskTable = atRisk.length
      ? '<div class="rh-card"><h3>At-risk students <span class="rh-pill">attendance dropped</span></h3>'
        + '<p class="rh-sub">Recent check-ins fell off the student\'s own baseline.</p>'
        + '<table class="rh-table"><thead><tr><th>Member</th><th>School</th><th>Recent</th><th>Baseline</th></tr></thead><tbody>'
        + atRisk.map(function (a) { return '<tr><td>' + esc(a.name) + '</td><td>' + esc(a.label) + '</td><td>' + a.recent + '</td><td>' + a.baseline + '</td></tr>'; }).join('')
        + '</tbody></table></div>'
      : '<div class="rh-card"><h3>At-risk students</h3><div class="rh-empty">No students flagged in range.</div></div>';
    return tiles + statusBars + locTable + riskTable;
  }

  function tile(label, value) {
    return '<div class="rh-tile"><span>' + esc(label) + '</span><strong>' + esc(value) + '</strong></div>';
  }

  function body(state) {
    if (state.error) return '<p class="rh-err">' + esc(state.error) + '</p>';
    if (state.loading) return '<div class="rh-empty">Loading…</div>';
    if (state.tab === 'ar-aging') return renderAr(state.data['ar-aging']);
    if (state.tab === 'attendance') return renderAttendance(state.data.attendance);
    return renderRetention(state.data.retention);
  }

  function render(state) {
    return '<div class="rh">' + tabs(state) + filterBar(state) + body(state)
      + '<p class="rh-foot">Read-only · finance view · ' + esc(state.scopeLabel || 'All brands') + '. No cards are charged and nothing is written.</p></div>';
  }

  function dataKey(tab) { return tab; }

  function mount(rootEl, opts) {
    opts = opts || {};
    var doc = rootEl.ownerDocument || document;
    injectStyles(doc);
    var today = new Date();
    var iso = function (d) { return d.toISOString().slice(0, 10); };
    var ago = new Date(today.getTime() - 29 * 86400000);
    var state = {
      tab: opts.tab || 'ar-aging',
      brand: opts.brand || 'all',
      location: opts.location || 'all',
      from: opts.from || iso(ago),
      to: opts.to || iso(today),
      asOf: opts.asOf || iso(today),
      scopeLabel: 'All brands',
      data: {},
      loading: false,
      error: null,
    };
    var provider = opts.provider || {};

    function paint() { rootEl.innerHTML = render(state); }
    function readControls() {
      ['brand', 'location', 'from', 'to', 'asOf'].forEach(function (k) {
        var el = rootEl.querySelector('[data-rh="' + k + '"]');
        if (el) state[k] = el.value;
      });
      var allowed = schoolsForBrand(state.brand).map(function (s) { return s.id; });
      if (state.location !== 'all' && allowed.indexOf(state.location) === -1) state.location = 'all';
    }
    function refresh() {
      state.error = null;
      if (!provider.load) { paint(); return; }
      state.loading = true; paint();
      Promise.resolve(provider.load(state.tab, state)).then(function (rep) {
        state.loading = false;
        state.data[dataKey(state.tab)] = rep;
        if (rep && rep.scope && rep.scope.label) state.scopeLabel = rep.scope.label;
        paint();
      }, function (err) {
        state.loading = false;
        state.error = (err && err.message) || 'Could not load the report.';
        paint();
      });
    }

    rootEl.addEventListener('change', function (ev) {
      if (!ev.target || !ev.target.getAttribute('data-rh')) return;
      readControls(); paint();
    });
    rootEl.addEventListener('click', function (ev) {
      var tab = ev.target && ev.target.closest ? ev.target.closest('[data-rh-tab]') : null;
      if (tab) { state.tab = tab.getAttribute('data-rh-tab'); refresh(); return; }
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-rh-action]') : null;
      if (!btn) return;
      readControls();
      var action = btn.getAttribute('data-rh-action');
      if (action === 'refresh') { refresh(); return; }
      if (action === 'csv' && provider.download) {
        Promise.resolve(provider.download(state.tab, state)).then(function (file) {
          if (file && file.text != null) triggerDownload(doc, file.filename, file.text);
        }, function (err) { state.error = (err && err.message) || 'Download failed.'; paint(); });
      }
    });

    paint();
    refresh();
    return { getState: function () { return state; }, refresh: refresh };
  }

  function triggerDownload(doc, filename, text) {
    var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    var url = (doc.defaultView || window).URL.createObjectURL(blob);
    var a = doc.createElement('a');
    a.href = url; a.download = filename || 'report.csv';
    (doc.body || doc.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { (doc.defaultView || window).URL.revokeObjectURL(url); }, 0);
  }

  return { STYLE_ID: STYLE_ID, CSS: CSS, injectStyles: injectStyles, render: render, mount: mount, money: money, BRANDS: BRANDS, SCHOOLS: SCHOOLS, schoolsForBrand: schoolsForBrand };
});
