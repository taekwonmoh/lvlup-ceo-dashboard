/* Retention Radar. Compact multi-school queue for quiet students.
   Sample mode uses fictional names only. Live reads /v1/retention-radar.
   Message send stays behind the existing delivery flags. Nothing is charged. */
(function (root) {
  var SCHOOLS = [
    { id: 'all', name: 'All Schools' },
    { id: 'waunakee', name: 'LVLUP Waunakee' },
    { id: 'eastmad', name: 'LVLUP East Madison' },
    { id: 'verona', name: 'LVLUP Verona' },
    { id: 'deforest', name: 'LVLUP DeForest' },
    { id: 'goninjaW', name: 'Go Ninja Waunakee' },
    { id: 'goninjaV', name: 'Go Ninja Verona' },
  ];
  var BUCKETS = [
    { id: 'all', name: 'All At-Risk' },
    { id: 'urgent', name: '14+ Days Absent' },
    { id: 'no_class', name: 'No Class On Record' },
    { id: 'warning', name: '10–13 Days' },
    { id: 'new_member', name: 'New Member Drop-Off' },
    { id: 'snoozed', name: 'Snoozed' },
  ];

  var PAGE = 20;
  var state = {
    school: 'all',
    top: null, // the school at the top of the CRM the last time this was drawn
    shown: 20,
    more: {},
    bucket: 'all',
    live: null,
    error: '',
    asked: '',
    side: '',
    sheet: null,
    note: '',
    reason: '',
    sample: sampleRows(),
  };

  function sampleRows() {
    return [
      row('s-new-w', 'Avery Sample', 'waunakee', 'Taekwondo', 'White Belt', 8, '2026-12-13', 'new_member', null, null, false),
      row('s-new-g', 'Quinn Sample', 'goninjaW', 'Movement Academy', 'Recruit', 9, '2026-12-12', 'new_member', '2026-12-18', 'logged', false),
      row('s-hold-v', 'Riley Sample', 'verona', 'Taekwondo', 'Green Belt', 3, '2026-12-10', 'hold_return', null, null, false),
      row('s-urg-e', 'Jordan Sample', 'eastmad', 'Taekwondo', 'Blue Belt', 16, '2026-12-05', 'urgent', '2026-12-16', 'disabled', false),
      row('s-urg-d', 'Casey Sample', 'deforest', 'Taekwondo', 'Camo Belt', 21, '2026-11-30', 'urgent', null, null, false),
      row('s-warn-w', 'Morgan Sample', 'waunakee', 'Mini Tigers', 'White Belt', 11, '2026-12-10', 'warning', null, null, false),
      row('s-warn-gv', 'Parker Sample', 'goninjaV', 'Movement Academy', 'Rookie', 12, '2026-12-09', 'warning', '2026-12-19', 'copied', false),
      row('s-snz-w', 'Harper Sample', 'waunakee', 'Taekwondo', 'Orange Belt', 18, '2026-12-03', 'urgent', '2026-12-17', 'logged', true, '2026-12-28', 'Family vacation'),
    ];
  }

  function row(id, name, school, program, rank, days, last, risk, outreachOn, outreachStatus, snoozed, until, reason) {
    return {
      memberId: id,
      name: name,
      locationId: school,
      schoolLabel: schoolName(school),
      program: program,
      rank: rank,
      daysSince: days,
      lastCheckinOn: last,
      risk: risk,
      riskLabel: risk === 'new_member' ? 'New member drop-off' : risk === 'hold_return' ? 'Hold return' : risk === 'urgent' ? (last ? '14+ days absent' : 'No class on record') : '10–13 days',
      lastOutreachOn: outreachOn,
      lastOutreachStatus: outreachStatus,
      snoozed: !!snoozed,
      snoozedUntil: until || null,
      snoozeReason: reason || '',
      template: templateFor(name, school, risk, days),
    };
  }

  function schoolName(id) {
    var hit = SCHOOLS.filter(function (s) { return s.id === id; })[0];
    return hit ? hit.name : id;
  }

  function templateFor(name, school, risk, days) {
    var first = String(name || 'there').split(/\s+/)[0];
    var place = schoolName(school);
    if (risk === 'new_member') {
      return {
        subject: 'We missed ' + first + ' at ' + place,
        text: 'Hi ' + first + ' family,\n\nWe missed seeing ' + first + ' at ' + place + ' this week and wanted to check in.\nThe first few weeks are when class starts to feel familiar, and we would love to help them settle in.\n\nIf something came up, reply and let us know. We are happy to save a spot in the next class that fits.\n\nSee you on the mats,\n' + place,
        textBody: place + ': we missed ' + first + ' this week and wanted to check in.',
      };
    }
    if (risk === 'hold_return') {
      return {
        subject: first + ' is welcome back at ' + place,
        text: 'Hi ' + first + ' family,\n\n' + first + '\'s hold at ' + place + ' is wrapping up, and we wanted to make coming back easy.\nReply with a class that works and we will look for them on the mat.\n\nSee you soon,\n' + place,
        textBody: place + ': ' + first + '\'s hold is wrapping up.',
      };
    }
    return {
      subject: 'Checking in on ' + first + ' from ' + place,
      text: 'Hi ' + first + ' family,\n\nWe have not seen ' + first + ' at ' + place + ' in ' + days + ' days and wanted to check in.\nIf they are out sick, traveling, or need a different class time, reply and we will help.\n\nWe miss them on the mat.\n\n' + place,
      textBody: place + ': we have not seen ' + first + ' in ' + days + ' days and wanted to check in.',
    };
  }

  function esc(ctx, value) {
    if (ctx && typeof ctx.esc === 'function') return ctx.esc(value);
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function rowsFor(ctx) {
    if (ctx && ctx.live && state.live && state.live.rows) return state.live.rows.map(function (item) {
      return Object.assign({ snoozed: state.bucket === 'snoozed' }, item);
    });
    return state.sample;
  }

  function visible(ctx) {
    return rowsFor(ctx).filter(function (item) {
      if (state.school !== 'all' && item.locationId !== state.school) return false;
      if (ctx && ctx.live) return true;
      if (state.bucket === 'snoozed') return item.snoozed;
      if (item.snoozed) return false;
      if (state.bucket === 'all') return true;
      if (state.bucket === 'urgent') return quietKind(item) === 'away';
      if (state.bucket === 'no_class') return quietKind(item) === 'noClass';
      if (state.bucket === 'warning') return item.risk === 'warning';
      if (state.bucket === 'new_member') return item.risk === 'new_member';
      return true;
    });
  }

  /** Sample rows only. The server sorts the live ones by the same rule (quietKind in retention-radar.ts). */
  function quietKind(item) {
    if (item.risk === 'hold_return' || String(item.locationId).indexOf('goninja') === 0 || item.daysSince < 14) return '';
    return item.lastCheckinOn ? 'away' : 'noClass';
  }

  function summary(ctx) {
    var totals = { all: 0, urgent: 0, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0, away: 0, noClass: 0 };
    var bySchool = SCHOOLS.filter(function (s) { return s.id !== 'all'; }).map(function (s) {
      return { locationId: s.id, label: s.name, all: 0, urgent: 0, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0, away: 0, noClass: 0 };
    });
    if (ctx && ctx.live && state.live && state.live.summary) {
      var one = (state.live.summary.bySchool || []).filter(function (s) { return s.locationId === state.school; })[0];
      return state.school === 'all' ? state.live.summary : Object.assign({}, one || totals, { bySchool: state.live.summary.bySchool });
    }
    rowsFor(ctx).forEach(function (item) {
      var school = bySchool.filter(function (s) { return s.locationId === item.locationId; })[0];
      var bump = function (target) {
        if (item.snoozed) { target.snoozed += 1; return; }
        target.all += 1;
        if (item.risk === 'urgent') target.urgent += 1;
        if (item.risk === 'warning') target.warning += 1;
        if (item.risk === 'new_member') target.newMember += 1;
        if (item.risk === 'hold_return') target.holdReturn += 1;
        if (quietKind(item)) target[quietKind(item)] += 1;
      };
      bump(totals);
      if (school) bump(school);
    });
    totals.bySchool = bySchool;
    return totals;
  }

  function pretty(day) {
    if (!day) return 'No check-in yet';
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
    return m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] + ' ' + Number(m[3]) : day;
  }

  var OUTREACH = { sent: 'message sent', logged: 'note added', copied: 'message copied', disabled: 'message not sent', skipped: 'message not sent', failed: 'message not sent' };

  function outreachLine(item) {
    if (!item.lastOutreachOn) return 'No outreach yet';
    return 'Last outreach ' + pretty(item.lastOutreachOn) + (item.lastOutreachStatus ? ' · ' + (OUTREACH[item.lastOutreachStatus] || item.lastOutreachStatus) : '');
  }

  /** The list starts on the school picked at the top, and moves when that does. A school picked here stays until then. */
  function follow(ctx) {
    var top = ctx.schoolId ? ctx.schoolId() : null;
    if (top === null || top === state.top) return;
    state.top = top;
    state.school = SCHOOLS.some(function (school) { return school.id === top; }) ? top : 'all';
    state.shown = PAGE;
  }

  /** The parent to call. The number is only words, because a text always goes out from the CRM. */
  function parentLine(ctx, item) {
    var who = item.contact;
    if (!who || !who.phone) return '';
    var digits = String(who.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    var phone = digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : String(who.phone);
    return '<div class="rr-meta">' + esc(ctx, [who.name || 'Parent', phone, who.noTexts ? 'asked not to be texted' : ''].filter(Boolean).join(' · ')) + '</div>';
  }

  /** Opens a message for you to write. It sends nothing by itself. */
  function textHtml(ctx, item) {
    return item.contact && item.contact.phone && !item.contact.noTexts && ctx.can && ctx.can('messaging')
      ? '<button type="button" data-act="compose-member" data-id="' + esc(ctx, item.memberId) + '" data-name="' + esc(ctx, item.name) + '" data-channel="text">Text</button>' : '';
  }

  function page(ctx) {
    ctx = ctx || {};
    follow(ctx);
    if (ctx.live && !state.live) {
      return '<section class="rr-page" id="retention-radar"><div class="rr-head"><h1>Retention Radar</h1></div>' +
        (state.error ? '<div class="note" role="alert"><p>' + esc(ctx, state.error) + '</p><button type="button" class="big" data-act="rr-retry">Try again</button></div>' : '<p class="quiet">Loading…</p>') + '</section>';
    }
    var sum = summary(ctx);
    var list = visible(ctx);
    // One school is picked at the top of the CRM, so there is nothing to pick here.
    var one = ctx.live && state.top && state.top !== 'all';
    var html = '<section class="rr-page" id="retention-radar">';
    html += '<div class="rr-head"><h1>Retention Radar</h1><p class="meta">Quiet students, new-member drop-off, and hold returns' + (one ? ' at ' + esc(ctx, schoolName(state.top)) : ' across your schools') + '.' + (ctx.live ? '' : ' Sample names only in preview.') + '</p></div>';
    html += ctx.live ? (state.error ? '<div class="note" role="alert"><p>' + esc(ctx, state.error) + ' This list may be out of date.</p><button type="button" class="big" data-act="rr-retry">Try again</button></div>' : '') : '<p class="rr-banner">Sample mode. Nothing is sent, and no live member is shown.</p>';
    html += '<div class="rr-summary">';
    html += stat(sum.all, 'All at-risk');
    html += stat(sum.newMember, 'New drop-off');
    // The same students Today and the Members list count. An older server sends only the risk group.
    html += stat(sum.away == null ? sum.urgent : sum.away, 'Away 14+ days');
    if (sum.noClass) html += stat(sum.noClass, 'No class on record');
    html += stat(sum.warning, '10–13 days');
    html += stat(sum.snoozed, 'Snoozed');
    html += '</div>';
    if (!one) {
      html += '<div class="rr-schools">';
      (sum.bySchool || []).forEach(function (school) {
        html += '<button type="button" class="rr-school" data-act="rr-school" data-id="' + esc(ctx, school.locationId) + '"><b>' + school.all + '</b><span>' +
          esc(ctx, school.label.replace('LVLUP ', '').replace('Go Ninja ', 'GN ')) + '</span><small>' + school.newMember + ' new · ' + (school.away == null ? school.urgent : school.away) + ' away</small></button>';
      });
      html += '</div>';
      html += '<div class="rr-filters">';
      // On one side of the CRM only its own schools are answered, so only those are offered.
      var offered = (sum.bySchool || []).map(function (school) { return school.locationId; });
      SCHOOLS.filter(function (school) { return !ctx.side || school.id === 'all' || offered.indexOf(school.id) >= 0; }).forEach(function (school) {
        html += '<button type="button" class="rr-chip' + (state.school === school.id ? ' on' : '') + '" data-act="rr-school" data-id="' + school.id + '">' + esc(ctx, school.name) + '</button>';
      });
      html += '</div>';
    }
    html += '<div class="rr-buckets">';
    BUCKETS.forEach(function (bucket) {
      html += '<button type="button" class="rr-chip' + (state.bucket === bucket.id ? ' on' : '') + '" data-act="rr-bucket" data-id="' + bucket.id + '">' + esc(ctx, bucket.name) + '</button>';
    });
    html += '</div><div class="rr-list">';
    if (!list.length) html += '<p class="rr-empty">No students in this filter.</p>';
    list.slice(0, state.shown).forEach(function (item) {
      html += '<article class="rr-row" data-id="' + esc(ctx, item.memberId) + '">';
      html += '<div class="rr-row-top"><div><div class="rr-name">' + esc(ctx, item.name) + '</div><div class="rr-meta">' +
        esc(ctx, [item.program, item.rank].filter(Boolean).join(' · ') || 'No program yet') + '</div></div>';
      html += '<div class="rr-badges">' + (one ? '' : '<span class="rr-badge">' + esc(ctx, item.schoolLabel) + '</span>') + '<span class="rr-badge ' + esc(ctx, item.risk) + '">' + esc(ctx, item.riskLabel) + '</span></div></div>';
      html += '<div class="rr-meta">' + (item.lastCheckinOn ? 'Last class ' + esc(ctx, pretty(item.lastCheckinOn)) + ' · ' + item.daysSince + ' days ago' : 'No check-ins yet') + '</div>';
      html += '<div class="rr-meta">' + esc(ctx, outreachLine(item)) + (item.snoozedUntil ? ' · Snoozed until ' + esc(ctx, pretty(item.snoozedUntil)) : '') + '</div>';
      html += parentLine(ctx, item);
      html += '<div class="rr-acts">';
      var open = state.more[item.memberId] === true;
      html += '<button type="button" class="primary" data-act="rr-send" data-id="' + esc(ctx, item.memberId) + '">Send Check-In Message</button>' + textHtml(ctx, item);
      if (ctx.live) html += '<button type="button" data-act="open-member" data-id="' + esc(ctx, item.memberId) + '" data-name="' + esc(ctx, item.name) + '" data-school="' + esc(ctx, item.locationId) + '">Open profile</button>';
      html += '<button type="button" data-act="rr-row-more" data-id="' + esc(ctx, item.memberId) + '" aria-expanded="' + open + '">' + (open ? 'Less' : 'More') + '</button>';
      if (open) {
        html += '<button type="button" data-act="rr-copy" data-id="' + esc(ctx, item.memberId) + '">Copy Message</button>';
        html += '<button type="button" data-act="rr-note" data-id="' + esc(ctx, item.memberId) + '">Log Note</button>';
        html += '<button type="button" data-act="rr-snooze" data-id="' + esc(ctx, item.memberId) + '" data-days="7">Snooze 7</button>';
        html += '<button type="button" data-act="rr-snooze" data-id="' + esc(ctx, item.memberId) + '" data-days="14">Snooze 14</button>';
        html += '<button type="button" data-act="rr-dismiss" data-id="' + esc(ctx, item.memberId) + '">Dismiss / Resolved</button>';
      }
      html += '</div>';
      if (state.sheet && state.sheet.id === item.memberId) html += sheetHtml(ctx, item);
      html += '</article>';
    });
    if (list.length > state.shown) html += '<button type="button" class="big rr-more" data-act="rr-more">Show ' + Math.min(PAGE, list.length - state.shown) + ' more</button><p class="meta">' + state.shown + ' of ' + list.length.toLocaleString('en-US') + '</p>';
    html += '</div></section>';
    return html;
  }

  function stat(n, label) {
    return '<div class="rr-stat"><b>' + Number(n || 0) + '</b><span>' + label + '</span></div>';
  }

  function sheetHtml(ctx, item) {
    if (state.sheet.kind === 'note') {
      return '<div class="rr-sheet"><label>Note every instructor can see<textarea data-rr-note rows="3">' + esc(ctx, state.note) + '</textarea></label>' +
        '<button type="button" class="primary" data-act="rr-note-save" data-id="' + esc(ctx, item.memberId) + '">Save note</button></div>';
    }
    if (state.sheet.kind === 'snooze') {
      return '<div class="rr-sheet"><label>Optional reason<input data-rr-reason value="' + esc(ctx, state.reason) + '" placeholder="Family vacation or out sick"></label>' +
        '<button type="button" class="primary" data-act="rr-snooze-save" data-id="' + esc(ctx, item.memberId) + '" data-days="' + state.sheet.days + '">Snooze ' + state.sheet.days + ' days</button></div>';
    }
    if (state.sheet.kind === 'send') {
      return '<div class="rr-sheet"><p class="rr-meta">' + esc(ctx, item.template.subject) + '</p><p>' + esc(ctx, item.template.text).replace(/\n/g, '<br>') + '</p>' +
        '<button type="button" class="primary" data-act="rr-send-go" data-id="' + esc(ctx, item.memberId) + '">Send email</button>' +
        '<button type="button" data-act="rr-copy" data-id="' + esc(ctx, item.memberId) + '">Copy Message</button></div>';
    }
    return '';
  }

  function findSample(id) {
    return state.sample.filter(function (item) { return item.memberId === id; })[0];
  }

  function findLive(id) {
    var rows = (state.live && state.live.rows) || [];
    return rows.filter(function (item) { return item.memberId === id; })[0];
  }

  function current(ctx, id) {
    return ctx && ctx.live ? findLive(id) : findSample(id);
  }

  function copyText(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return Promise.resolve();
  }

  function pull(ctx) {
    if (!ctx || !ctx.live || typeof ctx.api !== 'function') return Promise.resolve();
    // Every school of the side on the screen, always: Today reads this same answer. The school picked here filters on screen.
    var side = ctx.side || '';
    var q = '/v1/retention-radar?bucket=' + encodeURIComponent(state.bucket) + (side ? '&side=' + side : '');
    // The other side has other schools. `follow` reads the school at the top again, so the list and its heading agree.
    if (side !== state.side) { state.side = side; state.live = null; state.school = 'all'; state.top = null; state.shown = PAGE; state.sheet = null; }
    state.asked = q;
    return ctx.api(q).then(function (res) {
      if (state.asked !== q) return;
      if (res && res.ok && res.body && Array.isArray(res.body.rows)) { state.live = res.body; state.error = ''; }
      else state.error = res && res.status === 403 ? 'Your login cannot open this list.' : 'This list did not load.';
      if (ctx.render) ctx.render();
    });
  }

  /** Say plainly when the server did not take a change. */
  function settled(ctx, res, good) {
    if (!ctx.toast) return;
    if (res && res.ok) ctx.toast('ok', good);
    else ctx.toast('bad', res && res.offline ? 'The CRM did not answer. Nothing was saved.' : 'That did not save.');
  }

  function handle(act, el, ctx) {
    ctx = ctx || {};
    if (!act || act.indexOf('rr-') !== 0) return false;
    if (act === 'rr-retry') { state.error = ''; pull(ctx); if (ctx.render) ctx.render(); return true; }
    var id = el.getAttribute('data-id') || '';
    if (act === 'rr-more') { state.shown += PAGE; if (ctx.render) ctx.render(); return true; }
    if (act === 'rr-row-more') { state.more[id] = !state.more[id]; if (ctx.render) ctx.render(); return true; }
    if (act === 'rr-school') {
      state.school = id || 'all';
      state.shown = PAGE;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rr-bucket') {
      state.bucket = id || 'all';
      state.shown = PAGE;
      if (ctx.live) pull(ctx); else if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rr-note') { state.sheet = { kind: 'note', id: id }; state.note = ''; if (ctx.render) ctx.render(); return true; }
    if (act === 'rr-snooze') { state.sheet = { kind: 'snooze', id: id, days: Number(el.getAttribute('data-days') || 7) }; state.reason = ''; if (ctx.render) ctx.render(); return true; }
    if (act === 'rr-send') { state.sheet = { kind: 'send', id: id }; if (ctx.render) ctx.render(); return true; }
    if (act === 'rr-copy') {
      var item = current(ctx, id);
      var text = item && item.template ? item.template.text : '';
      copyText(text).then(function () {
        if (ctx.live && ctx.api) ctx.api('/v1/retention-radar/members/' + id + '/copy', { method: 'POST', body: {} }).then(function () { pull(ctx); });
        else if (item) { item.lastOutreachOn = 'today'; item.lastOutreachStatus = 'copied'; }
        if (ctx.toast) ctx.toast('ok', 'Message copied. Nothing was sent.');
        if (ctx.render) ctx.render();
      });
      return true;
    }
    if (act === 'rr-note-save') {
      var noteEl = typeof document !== 'undefined' ? document.querySelector('[data-rr-note]') : null;
      var body = noteEl ? noteEl.value : state.note;
      if (ctx.live && ctx.api) {
        ctx.api('/v1/retention-radar/members/' + id + '/note', { method: 'POST', body: { body: body } }).then(function (res) {
          if (ctx.toast) ctx.toast(res && res.ok ? 'ok' : 'bad', res && res.ok ? 'Note saved for every instructor.' : 'The note was not saved.');
          if (res && res.ok) state.sheet = null;
          pull(ctx);
        });
      } else {
        var sample = findSample(id);
        if (sample) { sample.lastOutreachOn = 'today'; sample.lastOutreachStatus = 'logged'; }
        state.sheet = null;
        if (ctx.toast) ctx.toast('ok', 'Sample note logged on this device.');
        if (ctx.render) ctx.render();
      }
      return true;
    }
    if (act === 'rr-snooze-save') {
      var reasonEl = typeof document !== 'undefined' ? document.querySelector('[data-rr-reason]') : null;
      var reason = reasonEl ? reasonEl.value : state.reason;
      var days = Number(el.getAttribute('data-days') || 7);
      if (ctx.live && ctx.api) {
        ctx.api('/v1/retention-radar/members/' + id + '/snooze', { method: 'POST', body: { days: days, reason: reason } }).then(function (res) {
          if (res && res.ok) state.sheet = null;
          settled(ctx, res, 'Snoozed for ' + days + ' days.');
          pull(ctx);
        });
      } else {
        var snoozeRow = findSample(id);
        if (snoozeRow) { snoozeRow.snoozed = true; snoozeRow.snoozedUntil = days === 14 ? 'in 14 days' : 'in 7 days'; snoozeRow.snoozeReason = reason; }
        state.sheet = null;
        if (ctx.toast) ctx.toast('ok', 'Snoozed on this device.');
        if (ctx.render) ctx.render();
      }
      return true;
    }
    if (act === 'rr-dismiss') {
      if (ctx.live && ctx.api) {
        ctx.api('/v1/retention-radar/members/' + id + '/dismiss', { method: 'POST', body: { reason: 'Resolved' } }).then(function (res) { settled(ctx, res, 'Taken off the list.'); pull(ctx); });
      } else {
        state.sample = state.sample.filter(function (item) { return item.memberId !== id; });
        if (ctx.toast) ctx.toast('ok', 'Removed from the sample queue.');
        if (ctx.render) ctx.render();
      }
      return true;
    }
    if (act === 'rr-send-go') {
      if (ctx.live && ctx.api) {
        ctx.api('/v1/retention-radar/members/' + id + '/message', { method: 'POST', body: { channel: 'email' } }).then(function (res) {
          var sent = res && res.ok && res.body && res.body.sent === true;
          var why = res && res.offline ? 'The CRM did not answer. Check the profile before you send it again.'
            : res && res.body && res.body.reason === 'no_recipient' ? 'Not sent. There is no email on file for this family.'
            : 'Not sent. Copy the message and follow up another way.';
          if (ctx.toast) ctx.toast(sent ? 'ok' : 'bad', sent ? 'Email sent.' : why);
          if (sent) state.sheet = null;
          pull(ctx);
        });
      } else {
        var sendRow = findSample(id);
        if (sendRow) { sendRow.lastOutreachOn = 'today'; sendRow.lastOutreachStatus = 'disabled'; }
        state.sheet = null;
        if (ctx.toast) ctx.toast('ok', 'Delivery is off. Copy the message to follow up.');
        if (ctx.render) ctx.render();
      }
      return true;
    }
    return false;
  }

  function ownsHash(hash) {
    return hash === '#radar' || hash === '#retention';
  }

  function reset() {
    state.school = 'all';
    state.top = null;
    state.shown = PAGE;
    state.more = {};
    state.bucket = 'all';
    state.side = '';
    state.live = null;
    state.error = '';
    state.sheet = null;
    state.sample = sampleRows();
  }

  root.CrmRetentionRadar = {
    page: page,
    handle: handle,
    pull: pull,
    ownsHash: ownsHash,
    reset: reset,
    sampleRows: sampleRows,
    /** An answer for this side is here, so the same question need not be asked again. */
    loaded: function (side) { return !!state.live && !state.error && state.side === (side || ''); },
    state: state,
  };
})(typeof window !== 'undefined' ? window : globalThis);
