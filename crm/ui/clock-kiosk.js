/* The staff clock at staff.lvlupma.com/crm/clock.html. A name, a PIN, one big button. Nobody signs in.
 * It writes the same punches as the clock at /#clock, so both can be used at once. It does not need the CRM server.
 * A punch is on the device before it is on its way (clock-store.js), and the page says so while it waits. */
(function (root) {
  var R = root.CrmClockRules;
  var S = root.CrmClockStore;
  var desk = root.CrmShiftDesk;
  var doc = root.document;
  var OLD = '../classic.html#clock';
  var IDLE = 60000;          // nobody touched it: back to the names
  var state = { me: '', pin: '', first: '', open: false, tab: 'shifts', busy: '', said: null, bad: '', done: null };
  var touched = Date.now();
  var shown = '';
  var ICONS = { x: '<path d="M6 6l12 12M18 6 6 18"/>', back: '<path d="M20 5H9l-6 7 6 7h11zM17 9l-6 6M11 9l6 6"/>' };

  function esc(text) { return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function icon(name) { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>'; }
  function first() { return R.nameOf(S.data(), state.me).split(' ')[0]; }
  function draw() { use(); desk.draw(); }
  function home(said) { state.me = state.pin = state.first = state.busy = state.bad = ''; state.open = false; state.tab = 'shifts'; state.done = said || null; desk.close(); draw(); root.scrollTo(0, 0); }

  /* ---- What is on the screen ---- */

  function top() {
    var now = S.now();
    return '<header class="ck-top"><div><b id="ck-time">' + R.timeOf(now) + '</b><span id="ck-day">' + esc(R.dayWords(R.dateKey(now))) + '</span></div><h1>Staff clock</h1>' + (state.me ? '<button type="button" class="big" data-act="sft-ck-home">' + (state.open ? 'Done' : 'Back') + '</button>' : '') + '</header>' + lines();
  }
  /** No internet, and punches that wait on this device. */
  function lines() {
    var many = S.waiting().length;
    var kept = many ? (many === 1 ? '1 punch is' : many + ' punches are') + ' kept on this device and will be sent by themselves.' : '';
    if (S.offline() || S.problem() === 'load') return '<div class="ck-line off" role="alert"><b>No internet.</b> You can clock in and out. ' + (kept || 'Your punch is kept on this device and sent when the internet is back.') + ' Do not clear this browser.</div>';
    return many && S.problem() !== 'load' ? '<div class="ck-line" role="status">Sending. ' + kept + '</div>' : '';
  }
  function names(k) {
    var d = k.d();
    var all = R.clockStaff(d).sort(function (a, b) { return R.label(a).localeCompare(R.label(b)); });
    function group(title, list) {
      return list.length ? '<h2>' + title + '</h2><div class="ck-names">' + list.map(function (one) {
        var open = R.openPunch(d, one.id);
        var late = R.forgotten(open, S.now());
        return '<button type="button" class="ck-name' + (open ? late ? ' late' : ' in' : '') + '" data-act="sft-ck-who" data-id="' + esc(one.id) + '"><strong>' + esc(R.label(one)) + '</strong><span>' + (open ? late ? 'Forgot to clock out' : 'In since ' + R.timeOf(open.row.inAt) : 'Not in') + '</span></button>';
      }).join('') + '</div>' : '';
    }
    var open = R.trades(d).filter(function (row) { return row.status === 'open' && row.dateKey >= k.today(); }).length;
    return (state.done ? '<div class="ck-done ' + state.done.tone + '" role="status"><strong>' + esc(state.done.title) + '</strong><span>' + esc(state.done.words) + '</span></div>' : '') +
      '<p class="ck-ask">Press your name.</p>' + (all.length ? group('LVLUP', all.filter(function (one) { return !R.isNinja(one.loc); })) + group('Go Ninja', all.filter(function (one) { return R.isNinja(one.loc); })) : '<p class="quiet">Nobody is on the clock yet.</p>') +
      (open ? '<p class="ck-open">' + (open === 1 ? '1 shift needs' : open + ' shifts need') + ' somebody. Press your name to see ' + (open === 1 ? 'it' : 'them') + '.</p>' : '') +
      '<div class="ck-team">' + root.CrmShiftParts.team(k) + root.CrmTimeOffParts.holidaysHtml(k) + '</div>' + ways();
  }
  function ways() {
    return '<nav class="ck-ways" aria-label="More"><a href="../assets/team-handbook.pdf" target="_blank" rel="noopener">Staff handbook</a><a href="' + OLD + '">Report an injury</a><a href="' + OLD + '">Use the old clock</a></nav>';
  }
  function pad(k) {
    var set = !(k.d().pins || {})[state.me];
    var title = set ? (state.first ? 'Type the same PIN once more' : 'Choose a PIN of 4 digits') : 'Type your PIN';
    return '<div class="ck-pin"><h2>' + esc(R.nameOf(k.d(), state.me)) + '</h2><p>' + title + '</p><div class="ck-dots" role="img" aria-label="' + state.pin.length + ' of 4 digits">' + [0, 1, 2, 3].map(function (i) { return '<i class="' + (i < state.pin.length ? 'on' : '') + '"></i>'; }).join('') + '</div>' +
      '<p class="ck-bad" role="alert">' + esc(state.bad) + '</p><div class="ck-pad">' + ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'back'].map(function (key) {
        return key === '' ? '<span></span>' : '<button type="button" data-act="sft-ck-key" data-key="' + key + '"' + (key === 'back' ? ' aria-label="Take the last digit away"' : '') + '>' + (key === 'back' ? icon('back') : key) + '</button>';
      }).join('') + '</div><p class="quiet">' + (set ? 'You use it every time you clock in or out.' : 'Forgot it? An owner can give you a new one.') + '</p></div>';
  }
  function mine(k) {
    var d = k.d();
    var open = R.openPunch(d, state.me);
    var late = R.forgotten(open, S.now());
    var today = R.dayHours(d, state.me, k.today()).mins;
    var week = R.week(R.monday(k.today())).reduce(function (sum, on) { return sum + R.dayHours(d, state.me, on).mins; }, 0);
    var html = '<div class="ck-me"><h2>Hi ' + esc(first()) + '</h2>' + root.CrmShiftParts.noticeHtml(k, state.me);
    if (late) {
      html += '<div class="ck-late"><p><b>You forgot to clock out.</b> You clocked in on ' + esc(R.dayWords(open.day, k.today())) + ' at ' + R.timeOf(open.row.inAt) + '. When did you leave?</p><label class="sft-field"><span>I left at</span><input type="time" id="ck-left"></label><button type="button" class="ck-big" data-act="sft-ck-left">Save the time</button></div>';
    } else {
      html += '<p class="ck-now">' + (open ? 'You are clocked in since ' + R.timeOf(open.row.inAt) + '.' : 'You are not clocked in.') + '</p><button type="button" class="ck-big' + (open ? ' out' : '') + '" data-act="sft-ck-punch"' + (state.busy ? ' disabled' : '') + '>' + (state.busy || (open ? 'Clock out' : 'Clock in')) + '</button>';
    }
    html += '<p class="ck-bad" role="alert">' + esc(state.bad) + '</p><p class="sft-sums"><span><b>' + R.hours(Math.round(today)) + '</b> today</span><span><b>' + R.hours(Math.round(week)) + '</b> this week</span></p></div>';
    var tabs = [['shifts', 'My shifts'], ['cover', 'Cover a shift'], ['off', 'Time off']];
    return html + '<div class="ck-tabs">' + k.choice('cktab', tabs, state.tab, 'More') + '</div>' +
      (state.tab === 'shifts' ? '<section class="card sft-card"><h2>My next two weeks</h2>' + root.CrmShiftParts.myDays(k, state.me, true) + '</section>' : '') +
      (state.tab === 'cover' ? '<section class="card sft-card"><h2>Can you cover?</h2>' + root.CrmShiftParts.covers(k, state.me) + '</section>' : '') +
      (state.tab === 'off' ? '<div class="ck-off">' + k.button('ask', 'Ask for time off', {}, 'primary') + '</div>' + root.CrmTimeOffParts.mineHtml(k, state.me) : '');
  }
  function page(k) {
    root.CrmShiftParts.use(esc);
    if (!S.data()) {
      var closed = S.problem() === 'closed';
      return top() + '<div class="ck-wait"><p>' + (closed ? 'The clock did not open.' : S.problem() === 'load' || S.offline() ? 'There is no internet, and this device has not opened the clock before. It tries again by itself. Until then, write your time on paper and tell a manager.' : 'Opening the clock.') + '</p><a class="big" href="' + OLD + '">Use the old clock</a></div>';
    }
    return top() + '<div class="ck-body">' + (!state.me ? names(k) : !state.open ? pad(k) : mine(k)) + '</div>' + (state.said ? '<div class="ck-toast ' + state.said.tone + '" role="status">' + esc(state.said.words) + '</div>' : '');
  }

  /* ---- PIN ---- */

  function key(value) {
    if (!state.me || state.open) return;
    if (value === 'back') { state.pin = state.pin.slice(0, -1); draw(); return; }
    if (state.pin.length >= 4) return;
    state.pin += value;
    state.bad = '';
    draw();
    if (state.pin.length < 4) return;
    var who = state.me;
    var pin = state.pin;
    var hash = (S.data().pins || {})[who];
    if (!hash && !state.first) { state.first = pin; state.pin = ''; draw(); return; }
    if (!hash && state.first !== pin) { state.first = state.pin = ''; state.bad = 'Those were two different PINs. Start again.'; draw(); return; }
    R.pinHash(pin).then(function (typed) {
      if (state.me !== who || state.pin !== pin) return;
      if (hash && typed !== hash) { state.pin = ''; state.bad = 'That is not the right PIN. Try again.'; draw(); return; }
      if (!hash) { var out = {}; out['pins/' + who] = typed; S.save(out).catch(function () { say('bad', 'Your PIN was not saved. Choose it again next time.'); }); }
      state.open = true;
      state.pin = state.first = '';
      draw();
    });
  }

  /* ---- Clock in and out ---- */

  function where() {
    return new Promise(function (resolve) {
      var geo = root.navigator.geolocation;
      if (!geo) return resolve({ error: 'no-geo' });
      geo.getCurrentPosition(function (pos) { resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }); }, function (err) { resolve({ error: err.code === 1 ? 'denied' : 'unavailable' }); }, { enableHighAccuracy: true, timeout: S.offline() ? 5000 : 12000, maximumAge: 0 });
    });
  }
  function punch() {
    if (state.busy) return;
    var who = state.me;
    var now = S.now(); // the time of the press, not of the answer about the place
    var way = R.openPunch(S.data(), who) ? 'out' : 'in';
    state.busy = 'Looking where you are';
    state.bad = '';
    draw();
    where().then(function (pos) {
      state.busy = '';
      touched = Date.now();
      var d = S.data();
      var open = R.openPunch(d, who);
      var name = R.nameOf(d, who).split(' ')[0];
      var got = way === 'in' ? R.clockIn(d, who, pos, now, S.offline()) : open ? R.clockOut(d, who, open, pos, now) : { stop: 'gone' };
      if (got.stop) {
        state.bad = got.stop === 'no-place' ? 'The clock does not know where this device is. Turn on location for this page in the settings of the device, then press again.'
          : got.stop === 'away' ? 'You are ' + R.far(got.fence.dist) + ' from ' + R.place(got.fence.loc).name + '. You can clock in only at a school.'
          : got.stop === 'already' ? 'You are clocked in already.' : 'You were clocked out already.';
        draw();
        return;
      }
      var kept = S.punch({ id: who, day: way === 'in' ? got.day : open.day, eid: way === 'in' ? got.eid : open.eid, way: way, at: now, save: got.save });
      if (!kept) { state.bad = 'That was not saved. Write down the time, ' + R.timeOf(now) + ', and tell a manager.'; draw(); return; }
      var worked = way === 'out' ? ' You worked ' + R.hours(Math.round((now - open.row.inAt) / 60000)) + '.' : '';
      home({ tone: way, title: name + ', you are clocked ' + way + '.', words: R.timeOf(now) + '.' + worked + (S.offline() ? ' No internet: it is kept on this device and sent later.' : '') + (pos.error && got.fence.set ? ' The place is not known, so a manager will look at it.' : way === 'out' && got.fence.set && !got.fence.ok ? ' You are not at a school, so a manager will look at it.' : '') });
      root.setTimeout(function () { if (state.done && Date.now() - touched > 7000) { state.done = null; draw(); } }, 8000);
    });
  }
  function left() {
    var open = R.openPunch(S.data(), state.me);
    var box = doc.getElementById('ck-left');
    if (!open || !box) return;
    var end = R.endAt(open.day, open.row.inAt, box.value);
    if (!end || end > S.now() || end <= open.row.inAt) { state.bad = !box.value ? 'Fill in the time you left.' : 'That time is not possible. You came in at ' + R.timeOf(open.row.inAt) + '.'; var was = box.value; draw(); doc.getElementById('ck-left').value = was; return; }
    if (end - open.row.inAt > R.MISSED_HOURS * 3600000) { state.bad = 'That would be ' + R.hours(Math.round((end - open.row.inAt) / 60000)) + '. Look at the time again, or ask a manager.'; draw(); return; }
    var save = R.fillOut(state.me, open.day, open.eid, end, 'self', S.now());
    if (!S.punch({ id: state.me, day: open.day, eid: open.eid, way: 'out', at: S.now(), save: save })) { state.bad = 'That was not saved. Tell a manager you left at ' + R.timeOf(end) + '.'; draw(); return; }
    state.bad = '';
    say('ok', 'Saved. You worked ' + R.hours(Math.round((end - open.row.inAt) / 60000)) + ' that day. To start now, press Clock in.');
  }
  function say(tone, words) {
    var said = state.said = { tone: tone, words: words };
    draw();
    root.setTimeout(function () { if (state.said === said) { state.said = null; draw(); } }, 7000);
  }

  desk.add('clock', { html: page, acts: {
    'ck-who': function (el) { state.me = el.getAttribute('data-id'); state.pin = state.first = state.bad = ''; state.done = null; draw(); root.scrollTo(0, 0); },
    'ck-home': function () { home(); },
    'ck-key': function (el) { key(el.getAttribute('data-key')); },
    'ck-punch': punch,
    'ck-left': left,
  }, sets: { cktab: function (value) { state.tab = value; draw(); } } });

  function use() { desk.use({ on: true, kiosk: true, me: state.open ? state.me : '', esc: esc, icon: icon, toast: say, role: '', email: '', name: '', allowed: null, side: 'both', scope: 'all' }); }
  var app = doc.getElementById('app');
  function start() {
    use();
    app.innerHTML = desk.html('clock');
    desk.restore(null);
  }
  app.addEventListener('click', function (event) { var el = event.target.closest && event.target.closest('[data-act]'); if (el) desk.handle(el.getAttribute('data-act'), el); });
  app.addEventListener('input', function (event) { desk.onInput(event.target); });
  app.addEventListener('change', function (event) { desk.onChange(event.target); });
  doc.addEventListener('keydown', function (event) {
    if (!state.me || state.open || event.metaKey || event.ctrlKey) return;
    if (/^\d$/.test(event.key)) key(event.key); else if (event.key === 'Backspace') key('back');
  });
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (kind) { doc.addEventListener(kind, function () { touched = Date.now(); }, { capture: true, passive: true }); });
  root.addEventListener('online', function () { S.retry(); draw(); });
  root.addEventListener('offline', draw);
  root.setInterval(function () {
    var now = S.now();
    var time = doc.getElementById('ck-time');
    if (time && time.textContent !== R.timeOf(now)) { time.textContent = R.timeOf(now); doc.getElementById('ck-day').textContent = R.dayWords(R.dateKey(now)); }
    var line = lines();
    if (line !== shown) { shown = line; draw(); }
    if (state.me && !state.busy && Date.now() - touched > IDLE) home();
    // A clock that is open for weeks gets the newest page once a night, when nobody is at it and nothing waits.
    if (R.hm(now) === '04:10' && !state.me && !S.waiting().length && !S.offline() && now - opened > 3600000) root.location.reload();
  }, 1000);
  root.setInterval(function () { S.retry(); }, 20000);
  var opened = Date.now();
  start();
})(typeof window !== 'undefined' ? window : globalThis);
