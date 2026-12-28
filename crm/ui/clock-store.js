/* The staff clock records: ceo/timeclock in the Firebase database that the classic dashboard uses.
 * One listener, one way to save. The connection is CrmGoogleSignIn.database(), the same as for the meeting agenda.
 *
 * On a CRM page the person is signed in with Google. The clock at /crm/clock.html works with nobody signed in, as
 * /#clock does: the database rules leave ceo/timeclock open for it.
 *
 * A press on Clock in or Clock out is written down on the device first, with press(). Finding the place takes up to 12
 * seconds. Then it becomes a punch, with punch(), which stays on the device until the database has it, or it is refused, and
 * stays with the reason until somebody has read it. So a lost connection, a reload or a flat battery does not lose one. */
(function (root) {
  var R = root.CrmClockRules;
  var LINE = 'lvlupClockWaiting';  // punches that are not in the database yet
  var PRESSED = 'lvlupClockPressed'; // presses that are not a punch yet, or did not become one: { id, way, at, raw, eid, stop }
  var COPY = 'lvlupClockCopy';     // who is on the clock, for a clock that starts without internet
  var ROOT = 'ceo/timeclock';
  var MINUTE = 60000;

  var box = fresh();
  var listeners = [];
  function fresh() {
    return { db: null, data: null, copied: false, problem: '', online: null, since: Date.now(), offset: 0, heard: null, sure: false, saving: 0, stops: [], sending: 0, rec: null, recKnown: false, seen: null, started: false, kiosk: false, notice: null };
  }
  function tell() { listeners.forEach(function (fn) { fn(); }); }
  function read(key) { try { return JSON.parse(root.localStorage.getItem(key) || 'null'); } catch (err) { return null; } }
  function write(key, value) { try { root.localStorage.setItem(key, JSON.stringify(value)); return true; } catch (err) { return false; } }

  function connect(kiosk) {
    return root.CrmGoogleSignIn.database().catch(function (err) {
      // Nobody signed in is fine for the clock. The scripts are loaded by now.
      if (kiosk && err.message === 'signed out' && root.firebase.database) return root.firebase.database();
      throw err;
    });
  }
  function open(kiosk) {
    if (box.started) return;
    var mine = box;
    box.started = true;
    box.kiosk = !!kiosk;
    box.problem = '';
    if (kiosk && !box.data) { var copy = read(COPY); if (copy && copy.staff) { box.data = copy; box.copied = true; box.offset = Number(copy.offset) || 0; } }
    connect(kiosk).then(function (db) {
      if (mine !== box) return;
      box.db = db;
      listen('.info/connected', function (snap) { if (box.online !== (snap.val() === true)) { box.online = snap.val() === true; box.since = Date.now(); if (box.online) { setTime(); flush(); } tell(); } });
      listen('.info/serverTimeOffset', function (snap) { if (typeof snap.val() !== 'number') return; box.heard = snap.val(); if (box.online) { setTime(); flush(); tell(); } });
      listen(ROOT, function (snap) {
        box.data = snap.val() || {};
        box.copied = false;
        box.problem = '';
        if (kiosk) { saveCopy(); flush(); }
        tell();
      }, function () { box.problem = 'closed'; tell(); });
      if (kiosk) box.recKnown = true; else readOwn(mine);
    }).catch(function (err) {
      if (mine !== box) return;
      box.started = false;
      box.problem = err && err.message === 'signed out' ? 'signed out' : 'load';
      box.online = box.online || false;
      tell();
      // A script that did not load is asked for again by itself.
      if (box.problem === 'load') root.setTimeout(function () { if (mine === box) open(kiosk); }, 15000);
    });
  }
  /** How far the clock of this device is off. It counts once there is a connection, and is kept for a start without one. */
  function setTime() {
    if (box.heard === null) return;
    box.offset = box.heard;
    box.sure = true;
    if (box.kiosk && box.data && !box.copied) saveCopy();
  }
  function listen(path, on, bad) {
    var ref = box.db.ref(path);
    ref.on('value', on, bad || function () {});
    box.stops.push(function () { ref.off('value', on); });
  }
  /** The record of this login in the classic dashboard: which tier and which schools. Each person may read their own. */
  function readOwn(mine) {
    var user = root.firebase && root.firebase.auth ? root.firebase.auth().currentUser : null;
    var email = user && user.email;
    if (!email) { box.recKnown = true; tell(); return; }
    box.db.ref('staff/' + R.emailKey(email)).once('value').then(function (snap) { return snap.val(); }, function () { return null; }).then(function (rec) {
      if (mine !== box) return;
      box.rec = rec;
      box.recKnown = true;
      tell();
    });
  }
  /** Only what a clock needs to start without internet: names, home schools, the places, and the start of punches that are
   *  still open, and how far the time of the device is off. This page opens on personal phones too. So the PINs in it are only of people who typed theirs on this device,
   *  and emails, paid days and Slack ids are not in it. */
  function saveCopy() {
    var staff = {};
    var pins = {};
    R.clockStaff(box.data).forEach(function (one) {
      staff[one.id] = { name: R.label(one), loc: one.loc || null };
      if (one.fullTime) staff[one.id].fullTime = true;
      if (seen().indexOf(one.id) >= 0 && (box.data.pins || {})[one.id]) pins[one.id] = box.data.pins[one.id];
    });
    var entries = {};
    var all = box.data.entries || {};
    Object.keys(all).forEach(function (id) {
      var open = R.openPunch(box.data, id);
      if (open && staff[id]) { entries[id] = {}; entries[id][open.day] = {}; entries[id][open.day][open.eid] = { inAt: open.row.inAt }; }
    });
    write(COPY, { staff: staff, pins: pins, seen: seen().filter(function (id) { return staff[id]; }), config: box.data.config || {}, entries: entries, offset: box.offset });
  }
  /** Who typed the right PIN on this device. */
  function seen() { if (!box.seen) { var copy = read(COPY); box.seen = copy && Array.isArray(copy.seen) ? copy.seen : []; } return box.seen; }
  function knows(id) { if (seen().indexOf(id) < 0) box.seen = seen().concat([id]); if (box.data && !box.copied) saveCopy(); }

  /** Several places in one save: all of them, or none. The page shows it at once; the answer comes when the database has it. */
  function save(changes) {
    if (!box.db || !Object.keys(changes).length) return Promise.reject(new Error(box.db ? 'nothing' : 'not open'));
    var mine = box;
    box.saving += 1;
    return box.db.ref(ROOT).update(changes).then(function () { done(); }, function (err) { done(); throw err; });
    function done() { mine.saving -= 1; if (mine === box) tell(); }
  }

  /* ---- Punches ---- */

  var spare = null; // for a browser that keeps nothing
  function presses() { var list = spare || read(PRESSED); return Array.isArray(list) ? list : []; }
  function keepPresses(list) { spare = write(PRESSED, list) ? null : list; }
  function samePress(a, b) { return a.id === b.id && a.way === b.way && a.at === b.at; }
  /** Write a press down, or write it again with `stop`, the reason why it is not a punch. */
  function press(row) { keepPresses(presses().filter(function (one) { return !samePress(one, row); }).concat([row])); }
  function pressDone(row) { keepPresses(presses().filter(function (one) { return !samePress(one, row); })); }

  function waiting() { var list = read(LINE); return Array.isArray(list) ? list.filter(function (row) { return row && row.id && row.save; }) : []; }
  /** Keep a punch, then send it. `row` is { id, day, eid, way: 'in' or 'out', at, raw, save }. `raw` is what the device itself
   *  said at the press; a typed time has none. False: this device cannot keep it. */
  function punch(row) {
    if (!write(LINE, waiting().concat([row]))) return box.online && box.db ? (send(correct(row)).catch(function () {}), true) : false;
    flush();
    tell();
    return true;
  }
  function name(row) { return [row.id, row.day, row.eid, row.way, row.at].join('/'); }
  function swap(row, next) { write(LINE, waiting().map(function (one) { return name(one) === name(row) ? next : one; })); }
  function forget(row) { write(LINE, waiting().filter(function (one) { return name(one) !== name(row); })); tell(); }
  function base(row) { return 'entries/' + row.id + '/' + row.day + '/' + row.eid; }
  /** The clock out that waits behind a clock in. */
  function outOf(row) { return waiting().filter(function (one) { return one.way === 'out' && one.id === row.id && one.day === row.day && one.eid === row.eid; })[0]; }
  /** What waits for one punch goes to another one: the clock out, and a press on Clock out that still looks for the place. */
  function move(row, to) {
    var out = outOf(row);
    if (out) swap(out, at(out, to.day, to.eid));
    keepPresses(presses().map(function (one) { return one.id === row.id && one.eid === row.eid && row.eid ? Object.assign({}, one, { eid: to.eid }) : one; }));
  }
  /** The same row for another day or another punch. */
  function at(row, day, eid) {
    var next = Object.assign({}, row, { day: day, eid: eid, save: {} });
    Object.keys(row.save).forEach(function (key) { next.save[base(next) + key.slice(base(row).length)] = row.save[key]; });
    return next;
  }
  /** The time of a press. The device can have the wrong time, and Firebase says by how much, but only with internet. So a
   *  press from before that is put right as soon as it is known. */
  function right(row) { return row.raw && box.sure && Math.abs(row.raw + box.offset - row.at) > MINUTE ? row.raw + box.offset : row.at; }
  /** A punch before it is sent, with the right time. A time that had to be changed, or that nobody could check, gets the mark
   *  for a manager: the time of the device may also have been changed after the press. */
  function correct(row) {
    if (!row.raw || row.checked) return row;
    var time = right(row);
    var next = Object.assign({}, row, { checked: box.sure, save: Object.assign({}, row.save) });
    if (box.sure && time === row.at) return next;
    if (row.way === 'out') {
      next.save[base(row) + '/outAt'] = time;
      next.save[base(row) + '/outOk'] = false;
      next.save[base(row) + '/outClock'] = true;
    } else {
      next.save[base(row)] = Object.assign({}, row.save[base(row)], { inAt: time, inOk: false, inClock: true });
      var day = R.dateKey(time);
      if (day !== row.day) { move(row, { day: day, eid: row.eid }); next = at(next, day, row.eid); }
    }
    swap(row, next);
    return next;
  }
  /** One punch into the database. All punches of the person are read there in the same step, so two devices cannot both
   *  write one: Firebase asks again when they changed meanwhile, also when this page has an old answer. */
  function send(row) {
    var out = row.way === 'in' ? outOf(row) : null;
    var got = null;
    var ask = out ? Object.assign({}, row, { end: out.save[base(out) + '/outAt'] }) : row;
    return box.db.ref(ROOT + '/entries/' + row.id).transaction(function (all) { got = R.settle(all, ask); return got.all; }).then(function (done) {
      if (!done.committed) throw new Error('not written');
      if (got.moved) move(row, got.moved);
      if (got.stop === 'twice') {
        if (out) forget(out);
        press({ id: row.id, way: 'in', at: row.save[base(row)].inAt, stop: 'twice', from: got.from, to: got.to, out: ask.end || null });
      } else if (got.stop) press({ id: row.id, way: 'out', at: row.save[base(row) + '/outAt'], stop: got.stop, other: got.other || null });
      forget(row);
    });
  }
  /** Sends what waits, one after the other. Only with a connection: without one nobody can see what another device wrote. */
  function flush() {
    if (!box.db || !box.online || (box.sending && Date.now() - box.sending < MINUTE)) return;
    // Firebase says the right time together with the connection. If it does not, the punch goes with a mark.
    if (!box.sure && Date.now() - box.since < 10000) return;
    var mine = box;
    var tried = [];
    mine.sending = Date.now();
    next();
    function next() {
      var row = mine === box && box.online ? waiting().filter(function (one) { return tried.indexOf(name(one)) < 0; })[0] : null;
      if (!row) { mine.sending = 0; return; }
      row = correct(row);
      tried.push(name(row));
      // Its start is on its way still.
      if (row.way === 'out' && waiting().some(function (one) { return one.way === 'in' && one.eid === row.eid && one.id === row.id; })) { next(); return; }
      send(row).catch(function () { /* it stays on the device, and is tried again */ }).then(next);
    }
  }
  /** The records with the punches on top that are still on this device. */
  function data() {
    var list = box.kiosk ? waiting() : [];
    if (!box.data || !list.length) return box.data;
    var out = Object.assign({}, box.data, { entries: Object.assign({}, box.data.entries) });
    list.forEach(function (row) {
      var mine = out.entries[row.id] = Object.assign({}, out.entries[row.id]);
      var day = mine[row.day] = Object.assign({}, mine[row.day]);
      var there = day[row.eid];
      if (row.way === 'in') { if (!there) day[row.eid] = row.save['entries/' + row.id + '/' + row.day + '/' + row.eid]; return; }
      if (!there || there.outAt) return;
      day[row.eid] = Object.assign({}, there);
      Object.keys(row.save).forEach(function (key) { day[row.eid][key.split('/').pop()] = row.save[key]; });
    });
    return out;
  }

  /** Slack, by the same small server the classic page uses. Its address and its key are in the database, not here. */
  function slack(what) {
    if (!box.db) return Promise.resolve({ ok: false, why: 'the connection is not open' });
    return Promise.all(['reportProxyUrl', 'webhookSecret'].map(function (key) { return box.db.ref('config/' + key).once('value').then(function (snap) { return snap.val(); }, function () { return ''; }); })).then(function (set) {
      if (!set[0] || !set[1]) return { ok: false, why: 'it is not set up for this login' };
      return root.fetch(String(set[0]).replace(/\/$/, '') + '/notify-schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ secret: set[1] }, what)) }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          return res.ok && !body.error ? { ok: body.ok !== false, sent: body.dmSent || 0, missed: body.notDmd || [], why: body.ok === false ? 'Slack is not set up' : '' } : { ok: false, why: 'the Slack server said no' };
        });
      }, function () { return { ok: false, why: 'the Slack server did not answer' }; });
    });
  }

  function reset() {
    box.stops.forEach(function (stop) { stop(); });
    box = fresh();
  }

  root.CrmClockStore = {
    open: open, reset: reset, retry: flush, data: data, save: save, punch: punch, waiting: waiting, press: press, presses: presses, pressDone: pressDone, right: right, knows: knows, slack: slack,
    now: function () { return Date.now() + box.offset; },
    problem: function () { return box.problem; },
    /** The people shown are from the last time there was internet. */
    copied: function () { return box.copied; },
    /** Without a connection for a few seconds. The first moments after opening do not count. */
    offline: function () { return root.navigator && root.navigator.onLine === false ? true : box.started || box.data ? !box.online && Date.now() - box.since > 5000 : false; },
    saving: function () { return box.saving; },
    own: function () { return box.recKnown ? box.rec || {} : null; },
    listen: function (fn) { listeners.push(fn); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
