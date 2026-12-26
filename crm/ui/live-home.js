/* What the live Today page shows a person at the desk: who to find, what needs a call,
 * and today's classes. Every number comes from the server; a dash means it did not load. */
(function (root) {
  function people(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  /** Quiet students from the Retention Radar, for the school on screen. */
  function quiet(ctx) {
    var sum = ctx.radar && ctx.radar.summary;
    if (!sum) return null;
    if (ctx.scope === 'all') return Number(sum.urgent) || 0;
    var row = (sum.bySchool || []).filter(function (school) { return school.locationId === ctx.scope; })[0];
    return row ? Number(row.urgent) || 0 : 0;
  }

  function item(esc, text, about, attrs) {
    return '<button type="button" class="rowbtn need-row" ' + attrs + '><span><strong>' + esc(text) + '</strong><span class="meta">' + esc(about) + '</span></span></button>';
  }

  function needsHtml(ctx) {
    var esc = ctx.esc;
    var today = ctx.today;
    var rows = [];
    // Left out for a login without billing access. Null means it could not be counted.
    var failed = today ? today.failedPayments : undefined;
    var away = quiet(ctx);
    var list = 'data-act="cmd-go" data-kind="page" data-tab="floor" data-hash="#failed-payments" data-floor="#failed-payments"';
    // Only a payment that was really tried is called one that did not go through. A server that does not say how many were tried gets words that fit them all.
    var declined = Number(today && today.failedDeclined) || 0;
    var expired = Number(today && today.failedExpired) || 0;
    var look = failed ? failed - declined - expired : 0;
    if (failed && declined) rows.push(item(esc, people(declined, 'family has a payment that did not go through', 'families have a payment that did not go through'), 'Open the list and call them', list));
    if (failed && expired) rows.push(item(esc, people(expired, 'family has only expired cards', 'families have only expired cards'), 'Open the list and ask for a new card', list));
    if (look > 0) rows.push(item(esc, people(look, 'family has a tuition payment that needs a look', 'families have a tuition payment that needs a look'), 'Open the list before you call anybody', list));
    if (ctx.leads) rows.push(item(esc, people(ctx.leads, 'new lead', 'new leads'), 'Call or book a trial', 'data-act="member-stage" data-stage="leads"'));
    if (away) rows.push(item(esc, people(away, 'student has', 'students have') + ' been away 14 days or more', 'Open Retention Radar', 'data-act="tab" data-tab="radar"'));
    if (ctx.ahead) rows.push(ctx.ahead);
    var calls = ctx.firstTasks || '';
    var known = today && (away != null || ctx.radarError);
    return '<section class="needs-you" aria-label="What needs you"><h2>What needs you</h2>' +
      (rows.join('') + calls || (known ? (ctx.radarError || failed === null ? '' : '<p class="quiet">Nothing is waiting.</p>') : ctx.todayError ? '<p class="quiet">This did not load.</p>' : '<p class="quiet">Loading…</p>')) +
      (failed === null ? '<p class="quiet">Tuition to look at could not be counted. Open Failed payments to check.</p>' : '') +
      (ctx.radarError ? '<p class="quiet">The list of quiet students did not load. Open Retention Radar to try again.</p>' : '') + '</section>';
  }

  function tile(esc, label, value) { return '<div class="kpi"><span>' + esc(label) + '</span><strong>' + esc(value == null ? '—' : String(value)) + '</strong></div>'; }

  function classesHtml(ctx) {
    var esc = ctx.esc;
    if (ctx.sessionsError) return '<h2>Classes</h2><div class="note" role="alert"><p>' + esc(ctx.sessionsError) + '</p><button type="button" class="big" data-act="retry-sessions">Try again</button></div>';
    if (!ctx.sessions) return '<h2>Classes</h2><p class="quiet">Loading classes…</p>';
    if (!ctx.classes.length) return '<h2>Classes</h2><p class="quiet">No classes today.</p>';
    var school = '';
    return '<h2>Classes</h2><p class="meta">Tap a class to check students in.</p>' + ctx.classes.map(function (cls) {
      var head = '';
      if (ctx.scope === 'all' && cls.locationId !== school) { school = cls.locationId; head = '<h3 class="school-sub">' + esc(ctx.school(cls.locationId).name) + '</h3>'; }
      var off = cls.status === 'cancelled';
      return head + '<button type="button" class="rowbtn class-row" data-act="class-open" data-id="' + esc(cls.id) + '"><span><strong>' + esc(ctx.time(cls.time) + ' · ' + cls.title) + '</strong><span class="meta">' +
        esc(off ? 'Canceled' : [cls.booked + ' booked', cls.waitlisted ? cls.waitlisted + ' waiting' : '', cls.instructor].filter(Boolean).join(' · ')) + '</span></span></button>';
    }).join('');
  }

  function deskHtml(ctx) {
    var esc = ctx.esc;
    var today = ctx.today;
    var failed = today ? today.failedPayments : undefined;
    return '<section class="live-desk-now" aria-label="Front desk"><div class="desk-now-acts"><button type="button" class="big primary" data-act="cmd-open">Find or check in</button>' +
      (ctx.canEnroll === false ? '' : '<button type="button" class="big" data-act="open-enroll">Enroll a student</button>') + (ctx.firstBook ? '<button type="button" class="big" data-act="fc-new">Book a first class</button>' : '') + (ctx.canSell === false ? '' : '<button type="button" class="big" data-act="open-pos">Sell something</button><button type="button" class="big" data-act="mp-walkin-open">Record cash or a check</button>') +
      '<a class="big" href="' + esc(ctx.clockUrl) + '" target="_blank" rel="noopener">Clock in or out</a></div>' +
      '<div class="kpis"><div class="kpi"><span>Classes today</span><strong>' + (ctx.sessions ? ctx.classes.filter(function (cls) { return cls.status !== 'cancelled'; }).length : '—') + '</strong></div>' +
      tile(esc, 'Checked in', today ? today.attendanceToday : null) + (failed === undefined ? '' : '<a class="kpi" href="#failed-payments"><span>Tuition to look at</span><strong>' + esc(failed === null ? '—' : String(failed)) + '</strong></a>') + '</div>' +
      (ctx.firstToday || '') + needsHtml(ctx) + classesHtml(ctx) + '</section>';
  }

  root.CrmLiveHome = { deskHtml: deskHtml };
})(typeof window !== 'undefined' ? window : globalThis);
