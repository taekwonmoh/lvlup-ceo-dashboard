/* A stand-in for the Firebase script of the staff clock pages. It works in a browser page and in a test. No network.
 * Records live in window.__clock = { tree, online, user, writes }. With `online` false a save is seen at once on this
 * page and gets its answer when the connection is back, as the real one does. window.__down(true) takes it down. */
(function (root) {
  var box = root.__clock = Object.assign({ tree: {}, online: true, user: null, writes: [], refuse: false }, root.__clock);
  var ears = [];
  var line = [];
  function copy(value) { return value === undefined || value === null ? null : JSON.parse(JSON.stringify(value)); }
  function kept(value) {
    if (value == null) return null;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.length ? value.map(kept) : null;
    var out = {};
    Object.keys(value).forEach(function (key) { var one = kept(value[key]); if (one !== null) out[key] = one; });
    return Object.keys(out).length ? out : null;
  }
  function read(path) {
    if (path === '.info/connected') return box.online;
    if (path === '.info/serverTimeOffset') return box.online ? box.offset || 0 : null; // it comes with the connection
    return path.split('/').filter(Boolean).reduce(function (at, key) { return at && at[key] !== undefined ? at[key] : null; }, box.tree);
  }
  function write(path, value) {
    var keys = path.split('/').filter(Boolean);
    var at = box.tree;
    keys.slice(0, -1).forEach(function (key) { at = at[key] = at[key] && typeof at[key] === 'object' ? at[key] : {}; });
    value = kept(value);
    if (value === null) delete at[keys[keys.length - 1]]; else at[keys[keys.length - 1]] = copy(value);
  }
  function check(value, path) {
    if (value === undefined || (typeof value === 'number' && !isFinite(value))) throw new Error('set failed: value at ' + path + ' is not allowed');
    if (value && typeof value === 'object') Object.keys(value).forEach(function (key) { if (/[.#$\[\]\/]/.test(key)) throw new Error('bad key ' + key); check(value[key], path + '/' + key); });
  }
  function tell() { ears.slice().forEach(function (one) { var now = JSON.stringify(read(one.path)); if (now !== one.last) { one.last = now; one.fn(snap(one.path)); } }); }
  function snap(path) { var value = copy(read(path)); return { val: function () { return value; }, exists: function () { return value !== null; } }; }
  function save(list) {
    list.forEach(function (row) { check(row[1], row[0]); });
    if (box.refuse) return Promise.reject(new Error('PERMISSION_DENIED'));
    box.writes.push(list);
    list.forEach(function (row) { write(row[0], row[1]); });
    tell();
    return new Promise(function (resolve) { if (box.online) resolve(); else line.push(resolve); });
  }
  function ref(path) {
    path = String(path || '').replace(/^\/|\/$/g, '');
    return {
      on: function (kind, fn) { var one = { path: path, fn: fn, last: JSON.stringify(read(path)) }; ears.push(one); Promise.resolve().then(function () { fn(snap(path)); }); return fn; },
      off: function (kind, fn) { ears = ears.filter(function (one) { return !(one.path === path && (!fn || one.fn === fn)); }); },
      once: function () { return Promise.resolve(snap(path)); },
      set: function (value) { return save([[path, value]]); },
      /** As the real one: first with what this page knew, which can be old, then with what is there. The last answer counts. */
      transaction: function (fn) {
        return new Promise(function (resolve, reject) {
          function go() {
            if (box.refuse) { reject(new Error('PERMISSION_DENIED')); return; }
            var next = fn(null);
            next = fn(copy(read(path)));
            if (next === undefined) { resolve({ committed: false, snapshot: snap(path) }); return; }
            check(next, path);
            if (JSON.stringify(kept(next)) !== JSON.stringify(kept(read(path)))) { box.writes.push([[path, next]]); write(path, next); tell(); }
            resolve({ committed: true, snapshot: snap(path) });
          }
          if (box.online) Promise.resolve().then(go); else line.push(go);
        });
      },
      update: function (value) { return save(Object.keys(value).map(function (key) { if (value[key] === undefined) throw new Error('undefined at ' + key); return [path + '/' + key, value[key]]; })); },
    };
  }
  root.__down = function (down) { box.online = !down; tell(); if (!down) line.splice(0).forEach(function (done) { done(); }); };
  root.__tell = tell;
  var auth = function () {
    return { get currentUser() { return box.user; }, onAuthStateChanged: function (fn) { setTimeout(function () { fn(box.user); }, 0); return function () {}; }, signOut: function () { box.user = null; return Promise.resolve(); } };
  };
  auth.GoogleAuthProvider = function () { this.setCustomParameters = function () {}; };
  root.firebase = { apps: [], initializeApp: function () { root.firebase.apps.push({}); }, auth: auth, database: function () { return { ref: ref }; } };
})(typeof window !== 'undefined' ? window : globalThis);
