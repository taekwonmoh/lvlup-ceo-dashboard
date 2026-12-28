/* The staff clock records: ceo/timeclock in the Firebase database that the classic dashboard uses.
 * One listener, one way to save. The connection is CrmGoogleSignIn.database(), the same as for the meeting agenda.
 *
 * On a CRM page the person is signed in with Google. The clock at /crm/clock.html works with nobody signed in, as
 * /#clock does: the database rules leave ceo/timeclock open for it.
 *
 * Punches of the clock page go through punch(). Each one is written down on the device before anything else, and
 * stays there until the database has it. So a lost connection, a reload or a flat battery does not lose a punch. */
(function (root) {
  var R = root.CrmClockRules;
  var LINE = 'lvlupClockWaiting';  // punches that are not in the database yet
  var COPY = 'lvlupClockCopy';     // who is on the clock, for a clock that starts without internet
  var ROOT = 'ceo/timeclock';

  var box = fresh();
  var listeners = [];
  function fresh() {
    return { db: null, data: null, copied: false, problem: '', online: null, since: Date.now(), offset: 0, saving: 0, stops: [], sent: {}, rec: null, recKnown: false, started: false, kiosk: false, notice: null };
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
    if (kiosk && !box.data) { var copy = read(COPY); if (copy && copy.staff) { box.data = copy; box.copied = true; } }
    connect(kiosk).then(function (db) {
      if (mine !== box) return;
      box.db = db;
      listen('.info/connected', function (snap) { if (box.online !== (snap.val() === true)) { box.online = snap.val() === true; box.since = Date.now(); if (box.online) flush(); tell(); } });
      listen('.info/serverTimeOffset', function (snap) { box.offset = Number(snap.val()) || 0; });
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
  /** Only what a clock needs to start without internet: people, PINs, the places, and punches that are still open. */
  function saveCopy() {
    var entries = {};
    var all = box.data.entries || {};
    Object.keys(all).forEach(function (id) {
      var open = R.openPunch(box.data, id);
      if (open) { var row = Object.assign({}, open.row); delete row.eid; entries[id] = {}; entries[id][open.day] = {}; entries[id][open.day][open.eid] = row; }
    });
    write(COPY, { staff: box.data.staff || {}, pins: box.data.pins || {}, config: box.data.config || {}, entries: entries });
  }

  /** Several places in one save: all of them, or none. The page shows it at once; the answer comes when the database has it. */
  function save(changes) {
    if (!box.db || !Object.keys(changes).length) return Promise.reject(new Error(box.db ? 'nothing' : 'not open'));
    var mine = box;
    box.saving += 1;
    return box.db.ref(ROOT).update(changes).then(function () { done(); }, function (err) { done(); throw err; });
    function done() { mine.saving -= 1; if (mine === box) tell(); }
  }

  /* ---- Punches ---- */

  function waiting() { var list = read(LINE); return Array.isArray(list) ? list : []; }
  /** Keep a punch, then send it. `row` is { id, day, eid, way: 'in' or 'out', save }. False: this device cannot keep it. */
  function punch(row) {
    if (!write(LINE, waiting().concat([row]))) return box.online && box.db ? (save(row.save).catch(function () {}), true) : false;
    flush();
    tell();
    return true;
  }
  function name(row) { return [row.id, row.day, row.eid, row.way, row.at].join('/'); }
  function forget(row) { write(LINE, waiting().filter(function (one) { return name(one) !== name(row); })); tell(); }
  function flush() {
    if (!box.db) return;
    var mine = box;
    waiting().reduce(function (before, row) {
      return before.then(function () {
        if (mine !== box || mine.sent[name(row)]) return null;
        mine.sent[name(row)] = true;
        // It may be there already: the answer was lost, or somebody typed the time meanwhile. Then it is not written again.
        return mine.db.ref(ROOT + '/entries/' + row.id + '/' + row.day + '/' + row.eid).once('value').then(function (snap) {
          var there = snap.val();
          if (row.way === 'in' ? there && there.inAt : there && there.outAt) return null;
          // Its start is not there: on its way still, or a manager took the punch away.
          if (row.way === 'out' && !there) { if (waiting().some(function (one) { return one.way === 'in' && one.eid === row.eid && one.id === row.id; })) throw new Error('later'); return null; }
          return mine.db.ref(ROOT).update(row.save);
        }).then(function () { forget(row); }, function () { delete mine.sent[name(row)]; });
      });
    }, Promise.resolve());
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
    open: open, reset: reset, retry: flush, data: data, save: save, punch: punch, waiting: waiting, slack: slack,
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
