/* What the live Today page shows a person at the desk: the class that matters now with its list,
 * the buttons, and what needs a call. An owner sees the numbers first. Every number comes from the server; a dash means it did not load. */
(function (root) {
  function people(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  /**
   * Quiet students from the Retention Radar, for the school on screen: the ones who came before, and the ones with
   * no class on record. The Members list counts them the same way. An older server has them in one number.
   */
  function quiet(ctx) {
    var sum = ctx.radar && ctx.radar.summary;
    if (!sum) return null;
    var row = ctx.scope === 'all' ? sum : (sum.bySchool || []).filter(function (school) { return school.locationId === ctx.scope; })[0] || {};
    return { away: Number(row.away == null ? row.urgent : row.away) || 0, noClass: Number(row.noClass) || 0 };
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
    if (today && today.splitChoices) rows.push(item(esc, 'Choose who pays for ' + people(today.splitChoices, 'family', 'families'), 'Nothing is billed until you do', list));
    if (today && today.splitShares) rows.push(item(esc, people(today.splitShares, 'share of a split bill is', 'shares of split bills are') + ' not paid', 'Open the list and call them', list));
    // Paid in the members app and still on the shelf. Left out by the server when there are none, and for a login without the Pro Shop.
    var aside = Number(today && today.appOrdersToSetAside) || 0;
    if (aside > 0 && ctx.canSell !== false) rows.push(item(esc, people(aside, 'app order', 'app orders') + ' to set aside', 'Open Pro Shop, Orders', 'data-act="cmd-go" data-kind="page" data-tab="pos" data-hash="#fulfillment" data-pos="fulfillment"'));
    if (ctx.leads) rows.push(item(esc, people(ctx.leads, 'new lead', 'new leads'), 'Call or book a trial', 'data-act="member-stage" data-stage="leads"'));
    var radar = 'data-act="tab" data-tab="radar"';
    if (away && away.away) rows.push(item(esc, people(away.away, 'student has', 'students have') + ' been away 14 days or more', 'Open Retention Radar', radar));
    if (away && away.noClass) rows.push(item(esc, people(away.noClass, 'student has', 'students have') + ' no class on record', 'Open Retention Radar', radar));
    if (ctx.ahead) rows.push(ctx.ahead);
    var calls = (ctx.autoTasks || '') + (ctx.firstTasks || '');
    // Every part has to be in for the chosen school before the page says that nothing is waiting.
    var known = today && (away != null || ctx.radarError) && ctx.leadsKnown !== false;
    return '<section class="needs-you" aria-label="What needs you"><h2>What needs you</h2>' +
      (rows.join('') + calls || (known ? (ctx.radarError || failed === null ? '' : '<p class="quiet">Nothing needs you right now.</p>') : ctx.todayError ? '<p class="quiet">This did not load.</p>' : '')) +
      (!known && !ctx.todayError ? '<p class="quiet" role="status">Loading…</p>' : '') +
      (failed === null ? '<p class="quiet">Tuition to look at could not be counted. Open Payments to fix to check.</p>' : '') +
      (ctx.radarError ? '<p class="quiet">The list of quiet students did not load. Open Retention Radar to try again.</p>' : '') + '</section>';
  }

  function tile(esc, label, value) { return '<div class="kpi"><span>' + esc(label) + '</span><strong>' + esc(value == null ? '—' : String(value)) + '</strong></div>'; }

  /* ---- today's classes ----
   * The one that matters now comes first, open with its list: a class that starts within a quarter
   * of an hour, or else the one going on, or else the next one. A class keeps its place for its own
   * first quarter of an hour, when children still walk in. Classes that start together share the
   * place, with a button for each. */
  var SOON = 15;
  var HANDS_OFF = 20000; // after a tap the lists stay where they are for this long, so the next tap meets the same children
  var touched = 0;
  var lastOpen = { key: '', start: null };
  if (root.document && root.document.addEventListener) ['pointerdown', 'keydown'].forEach(function (kind) { root.document.addEventListener(kind, function () { touched = Date.now(); }, true); });
  var OPEN_MOST = 3; // more than this at one time means several schools are on screen, so none opens by itself

  function minutes(time) { var at = String(time || '').split(':'); return Number(at[0]) * 60 + Number(at[1]); }

  /** { open, running, later, earlier }: what is on screen, in order. now is "16:25". `keep`: the start of the class that stays open while somebody is at work in it. */
  function plan(classes, now, keep) {
    var at = minutes(now);
    var rows = classes.map(function (cls) {
      var start = minutes(cls.time);
      var end = start + (Number(cls.dur) || 50);
      return { cls: cls, start: start, state: at >= end ? 'over' : at >= start ? 'on' : 'next', wait: start - at };
    }).sort(function (a, b) { return a.start - b.start || String(a.cls.title).localeCompare(String(b.cls.title)); });
    var real = rows.filter(function (row) { return row.cls.status !== 'cancelled' && row.state !== 'over'; });
    var next = real.filter(function (row) { return row.state === 'next'; })[0];
    var on = real.filter(function (row) { return row.state === 'on'; }).pop();
    var busy = on && at - on.start < SOON;
    var lead = next && next.wait <= SOON && !busy ? next : on || next;
    var stays = keep == null ? [] : rows.filter(function (row) { return row.start === keep && row.cls.status !== 'cancelled'; });
    var open = stays.length ? stays : lead ? real.filter(function (row) { return row.start === lead.start; }) : [];
    if (open.length > OPEN_MOST) open = [];
    function left(state) { return rows.filter(function (row) { return row.state === state && open.indexOf(row) < 0; }); }
    return { open: open, running: left('on'), later: left('next'), earlier: left('over') };
  }

  /** The same for the page: right after a tap the open class does not change. */
  function planNow(ctx) {
    var key = (ctx.classes[0] || {}).date + '|' + ctx.classes.map(function (cls) { return cls.id; }).join();
    var day = plan(ctx.classes, ctx.now, lastOpen.key === key && Date.now() - touched < HANDS_OFF ? lastOpen.start : null);
    lastOpen = { key: key, start: day.open.length ? day.open[0].start : null };
    return day;
  }

  /** The classes that open by themselves. Money first for an owner, so theirs stay closed. */
  function openIds(ctx) {
    if (ctx.numbersFirst || !ctx.sessions || ctx.sessionsError) return [];
    return planNow(ctx).open.map(function (row) { return row.cls.id; });
  }

  function whenText(row) {
    if (row.state === 'on') return 'On now';
    if (row.state !== 'next') return '';
    return row.wait <= 0 ? 'Starts now' : row.wait < 60 ? 'Starts in ' + row.wait + ' min' : '';
  }

  /** "In 3 of 14" on the day, "14 booked" before anybody is in. An older server does not send who is in. */
  function countText(cls, row) {
    var booked = Number(cls.booked) || 0;
    var came = cls.checkedIn;
    if (came == null || (row.state === 'next' && !came)) return booked + ' booked';
    return booked ? 'In ' + came + ' of ' + booked : 'Nobody booked';
  }

  function aboutText(ctx, row) {
    var cls = row.cls;
    if (cls.status === 'cancelled') return 'Canceled';
    return [ctx.scope === 'all' ? ctx.school(cls.locationId).name : '', cls.instructor].filter(Boolean).join(' · ');
  }

  function classRow(ctx, row) {
    var esc = ctx.esc;
    var cls = row.cls;
    var off = cls.status === 'cancelled';
    var about = [aboutText(ctx, row), off ? '' : countText(cls, row), !off && cls.waitlisted ? cls.waitlisted + ' waiting' : ''].filter(Boolean).join(' · ');
    return '<button type="button" class="rowbtn class-row" data-act="class-open" data-id="' + esc(cls.id) + '"><span><strong>' + esc(ctx.time(cls.time) + ' · ' + cls.title) + '</strong><span class="meta">' + esc(about) + '</span></span>' +
      (off || !whenText(row) ? '' : '<span class="home-when ' + row.state + '">' + esc(whenText(row)) + '</span>') + '</button>';
  }

  function shown(ctx, open) { return open.filter(function (row) { return row.cls.id === ctx.pick; })[0] || open[0]; }

  /** The list on screen is newer than the count that came with the day's classes. */
  function openCount(ctx, row) {
    var seen = ctx.counts ? ctx.counts(row.cls.id) : null;
    return countText(seen || row.cls, row);
  }

  /** Two classes that start together: one button each, so neither list hides the other. How many are in is said
   * over the list only: a button that grew with it moved the whole list under the next tap. */
  function sameTime(ctx, open) {
    if (open.length < 2) return '';
    var on = shown(ctx, open);
    return '<div class="chips home-same" aria-label="Classes at this time">' + open.map(function (row) {
      var place = ctx.scope === 'all' ? ctx.school(row.cls.locationId).name + ', ' : '';
      return '<button type="button" class="chip' + (row === on ? ' on' : '') + '" data-act="home-class" data-id="' + ctx.esc(row.cls.id) + '" aria-pressed="' + (row === on) + '">' + ctx.esc(place + row.cls.title) + '</button>';
    }).join('') + '</div>';
  }

  function openClass(ctx, row) {
    var esc = ctx.esc;
    var cls = row.cls;
    var list = ctx.list ? ctx.list(cls) : { html: '' };
    var count = openCount(ctx, row);
    var about = [list.own ? '' : count, aboutText(ctx, row), cls.waitlisted ? cls.waitlisted + ' waiting' : ''].filter(Boolean).join(' · ');
    return '<section class="card home-class" aria-label="' + esc(cls.title) + '"><button type="button" class="home-class-head" data-act="class-open" data-id="' + esc(cls.id) + '"><span><strong>' + esc(ctx.time(cls.time) + ' · ' + cls.title) + '</strong><span class="meta">' + esc(about) + '</span></span>' +
      (whenText(row) ? '<span class="home-when ' + row.state + '">' + esc(whenText(row)) + '</span>' : '') + '</button>' +
      '<div class="home-class-list' + (list.own ? '' : ' two') + '">' + list.html + '</div></section>';
  }

  /** Every class of the day was canceled with the day. The reason staff typed is said once. */
  function closedText(off) {
    var why = '';
    off.forEach(function (cls) { if (!why && cls.closedDay && cls.cancelReason) why = String(cls.cancelReason); });
    return 'Closed today.' + (why ? ' ' + why + (/[.!?]$/.test(why) ? '' : '.') : '');
  }

  function classesHtml(ctx) {
    var esc = ctx.esc;
    if (ctx.sessionsError) return '<h2>Classes</h2><div class="note" role="alert"><p>' + esc(ctx.sessionsError) + '</p><button type="button" class="big" data-act="retry-sessions">Try again</button></div>';
    if (!ctx.sessions) return '<h2>Classes</h2><p class="quiet">Loading classes…</p>';
    if (!ctx.classes.length) return '<h2>Classes</h2><p class="quiet">No classes today.</p>';
    // A canceled class is not in the day's lists. They are kept together under one fold, so a class that
    // replaced it does not sit beside it, and a closed day does not read as a day of classes.
    var off = ctx.classes.filter(function (cls) { return cls.status === 'cancelled'; });
    var runs = function (row) { return row.cls.status !== 'cancelled'; };
    var day = planNow(ctx);
    day.running = day.running.filter(runs); day.later = day.later.filter(runs); day.earlier = day.earlier.filter(runs);
    if (ctx.numbersFirst) { day.running = day.running.concat(day.open.filter(function (row) { return row.state === 'on'; })); day.later = day.open.filter(function (row) { return row.state === 'next'; }).concat(day.later); day.open = []; }
    var draw = function (row) { return classRow(ctx, row); };
    var left = day.open.concat(day.running, day.later).filter(function (row) { return row.cls.status !== 'cancelled'; });
    var first = day.open[0];
    var html = first ? '<h2>' + (first.state === 'on' ? 'On now' : first.state === 'over' ? 'Just ended' : 'Next class') + '</h2>' + sameTime(ctx, day.open) + openClass(ctx, shown(ctx, day.open)) : '';
    var shut = off.length === ctx.classes.length && off.some(function (cls) { return cls.closedDay; });
    if (shut) html += '<h2>Classes</h2><p class="quiet">' + esc(closedText(off)) + '</p>';
    else if (!left.length) html += '<h2>Classes</h2><p class="quiet">No more classes today.</p>';
    if (day.running.length) html += (first && first.state === 'on' ? '' : '<h2>On now</h2>') + day.running.map(draw).join('');
    if (day.later.length) html += '<h2>Later today</h2>' + day.later.map(draw).join('');
    if (day.earlier.length) {
      html += '<button type="button" class="home-fold" data-act="home-earlier" aria-expanded="' + (ctx.earlierOpen ? 'true' : 'false') + '"><strong>Earlier today</strong><span class="meta">' + esc(people(day.earlier.length, 'class', 'classes')) + '</span></button>' +
        (ctx.earlierOpen ? day.earlier.map(draw).join('') : '');
    }
    if (off.length) {
      html += '<button type="button" class="home-fold" data-act="home-canceled" aria-expanded="' + (ctx.canceledOpen ? 'true' : 'false') + '"><strong>Canceled today</strong><span class="meta">' + esc(people(off.length, 'class', 'classes')) + '</span></button>' +
        (ctx.canceledOpen ? off.map(function (cls) { return { cls: cls, start: minutes(cls.time), state: 'over', wait: 0 }; }).sort(function (a, b) { return a.start - b.start; }).map(draw).join('') : '');
    }
    return html;
  }

  /* ---- room for what is still loading ----
   * A part that waits for the server is as tall as it was the last time on this screen, so nothing
   * under it moves when the answer comes. The first time, a usual height is used. Only heights are kept. */
  var USUAL = { numbers: { all: [2180, 1600, 1250], one: [1515, 1195, 845] }, needs: { all: [320, 280, 280], one: [320, 280, 280] }, classes: { all: [480, 480, 480], one: [640, 480, 480] } };
  var heights = null;

  function kept() {
    if (heights) return heights;
    try { heights = JSON.parse(root.localStorage.getItem('lvlupHomeRoom') || '{}') || {}; } catch (err) { heights = {}; }
    return heights;
  }

  function room(name, scope, waiting, html, failed) {
    var width = Number(root.innerWidth) || 1280;
    var key = [name, scope === 'all' ? 'all' : 'one', Math.round(width / 40)].join('|');
    var tall = kept()[key] || USUAL[name][scope === 'all' ? 'all' : 'one'][width < 768 ? 0 : width < 1181 ? 1 : 2];
    return '<div class="home-room home-' + name + '" ' + (waiting ? 'style="min-height:' + tall + 'px" aria-busy="true"' : failed ? '' : 'data-room="' + key + '"') + '>' + html + '</div>';
  }

  /** After a draw: remember how tall each loaded part is. */
  function measure(doc) {
    var changed = false;
    Array.prototype.forEach.call(doc.querySelectorAll('.home-room') || [], function (part) {
      var key = part.getAttribute && part.getAttribute('data-room');
      var tall = key && part.offsetHeight ? Math.round(part.offsetHeight) : 0;
      if (tall && kept()[key] !== tall) { heights[key] = tall; changed = true; }
    });
    if (changed) try { root.localStorage.setItem('lvlupHomeRoom', JSON.stringify(heights)); } catch (err) { /* private window */ }
  }

  function deskHtml(ctx) {
    var esc = ctx.esc;
    var today = ctx.today;
    var failed = today ? today.failedPayments : undefined;
    var acts = '<div class="desk-now-acts"><button type="button" class="big primary" data-act="cmd-open">Find or check in</button>' +
      (ctx.canEnroll === false ? '' : '<button type="button" class="big" data-act="open-enroll">Enroll a student</button>') + (ctx.firstBook ? '<button type="button" class="big" data-act="fc-new">Book a first class</button>' : '') + (ctx.canSell === false ? '' : '<button type="button" class="big" data-act="open-pos">Sell something</button>' + (ctx.mayCash === false ? '' : '<button type="button" class="big" data-act="mp-walkin-open">Record cash or a check</button>')) +
      '<a class="big" href="' + esc(ctx.clockUrl) + '" target="_blank" rel="noopener">Clock in or out</a>' +
      (ctx.scheduleUrl ? '<a class="big" href="' + esc(ctx.scheduleUrl) + '" target="_blank" rel="noopener">Staff schedule</a>' : '') + '</div>';
    var hideTuition = today ? failed === undefined : !ctx.canBill;
    var classCount = ctx.classCount !== undefined ? ctx.classCount : ctx.sessions ? ctx.classes.filter(function (cls) { return cls.status !== 'cancelled'; }).length : null;
    var tiles = '<div class="kpis"><div class="kpi"><span>Classes today</span><strong>' + (classCount == null ? '—' : classCount) + '</strong></div>' +
      tile(esc, 'Checked in', today ? today.attendanceToday : null) + (hideTuition ? '' : '<a class="kpi" href="#failed-payments"><span>Tuition to look at</span><strong>' + esc(failed == null ? '—' : String(failed)) + '</strong></a>') + '</div>';
    var needs = room('needs', ctx.scope, !ctx.todayError && (!today || (!ctx.radar && !ctx.radarError) || ctx.leadsKnown === false), needsHtml(ctx), ctx.todayError || ctx.radarError);
    var classes = (ctx.firstToday || '') + room('classes', ctx.scope, !ctx.sessionsError && (!ctx.sessions || !!ctx.listLoading), classesHtml(ctx), ctx.sessionsError);
    return '<section class="live-desk-now" aria-label="Front desk">' + (ctx.numbersFirst ? acts + tiles + needs + classes : classes + acts + needs + tiles) + '</section>';
  }

  root.CrmLiveHome = { deskHtml: deskHtml, plan: plan, openIds: openIds, room: room, measure: measure };
})(typeof window !== 'undefined' ? window : globalThis);
