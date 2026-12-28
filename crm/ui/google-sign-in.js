/* Google sign-in for the staff desk.
   Same Firebase project as the HQ dashboard (lvlup-members-app).
   The live desk at /crm/ turns the popup on. The preview page turns it on
   only when ?testApi= is the TEST Worker origin, or on localhost with
   ?googleSignIn=1. Google’s own 2-step is the only extra check. This app
   does not email a login code and never shows the ID token. */
(function (root) {
  var CONFIG = {
    apiKey: 'AIzaSyAExV-Gva6QuVocM8Hq70VU7Le10piB8p4',
    authDomain: 'lvlup-members-app.firebaseapp.com',
    databaseURL: 'https://lvlup-members-app-default-rtdb.firebaseio.com',
    projectId: 'lvlup-members-app',
    storageBucket: 'lvlup-members-app.firebasestorage.app',
    messagingSenderId: '440131514498',
    appId: '1:440131514498:web:46165370923bc74994849b',
  };
  var TEST_WORKER_ORIGIN = 'https://lvlup-crm-test.mike-moh.workers.dev';

  function pageLocation() {
    try { return root.location || null; } catch (err) { return null; }
  }

  function previewStaffPage() {
    var loc = pageLocation();
    var path = loc ? String(loc.pathname || '') : '';
    return path === '/crm/preview/staff.html' || path.slice(-'/crm/preview/staff.html'.length) === '/crm/preview/staff.html';
  }

  function testWorkerParam() {
    var loc = pageLocation();
    var search = loc ? String(loc.search || '') : '';
    var raw = '';
    try { raw = new URLSearchParams(search).get('testApi') || ''; } catch (err) { return false; }
    if (!raw) return false;
    try { return new URL(raw).origin === TEST_WORKER_ORIGIN; } catch (err) { return false; }
  }

  function localhostQuery() {
    var loc = pageLocation();
    if (!loc) return false;
    var host = String(loc.hostname || '');
    var local = host === 'localhost' || host === '127.0.0.1';
    return local && /(?:[?&])googleSignIn=1(?:&|$)/.test(String(loc.search || ''));
  }

  function liveDeskPage() {
    try { if (root.CRM_LIVE_DESK === true) return true; } catch (err) { /* ignore */ }
    var loc = pageLocation();
    var path = loc ? String(loc.pathname || '') : '';
    return path === '/crm' || path === '/crm/' || path === '/crm/index.html'
      || path.slice(-'/crm/'.length) === '/crm/'
      || path.slice(-'/crm/index.html'.length) === '/crm/index.html';
  }

  function enabled() {
    if (liveDeskPage()) return true;
    if (localhostQuery()) return true;
    return previewStaffPage() && testWorkerParam();
  }

  /** Every page of ours that uses Firebase, the classic dashboard too, loads this one version from this one place. */
  function script(name) {
    return new Promise(function (resolve, reject) {
      var tag = document.createElement('script');
      tag.src = 'https://www.gstatic.com/firebasejs/10.12.0/firebase-' + name + '-compat.js';
      tag.onload = function () { resolve(); };
      tag.onerror = function () { reject(new Error(name)); };
      document.head.appendChild(tag);
    });
  }

  var loading = null;
  function loadSdk() {
    if (root.firebase && root.firebase.auth) return Promise.resolve();
    // Two callers at once share one load.
    loading = loading || script('app').then(function () { return script('auth'); });
    return loading.catch(function (err) { loading = null; throw err; });
  }

  function cardHtml(esc) {
    var note = enabled()
      ? 'Uses the same Google account as the staff dashboard. Google’s own 2-step is the only extra check.'
      : 'Google sign-in is off until the owner turns it on. This preview does not contact Google. Google’s own 2-step is the only extra check. This app does not email a code.';
    return '<div class="card sign-card" id="google-sign-card"><h3>Sign in</h3>' +
      '<p>' + esc(note) + '</p>' +
      '<button type="button" class="big primary" data-act="google-sign-in">Sign in with Google</button>' +
      '<p class="meta">A person without a staff access row can sign in with Google and still cannot open the desk.</p></div>';
  }

  function start(done) {
    if (!enabled()) {
      done('ok', 'Google sign-in stays off in this preview. The owner turns it on after approving the Firebase setup. No code is emailed.');
      return;
    }
    loadSdk().then(function () {
      if (!root.firebase.apps || !root.firebase.apps.length) root.firebase.initializeApp(CONFIG);
      var provider = new root.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      return root.firebase.auth().signInWithPopup(provider);
    }).then(function (result) {
      var user = result && result.user;
      if (!user || !user.getIdToken) {
        done('bad', 'Google sign-in did not finish. Try again.');
        return null;
      }
      return user.getIdToken().then(function (token) {
        done('token', token);
      });
    }).catch(function () {
      done('bad', liveDeskPage()
        ? 'Google sign-in did not finish. Try again.'
        : 'Google sign-in did not finish. The sample desk stays on screen. Nothing was charged.');
    });
  }

  function restore(done) {
    if (!enabled() || typeof done !== 'function') return;
    loadSdk().then(function () {
      if (!root.firebase.apps || !root.firebase.apps.length) root.firebase.initializeApp(CONFIG);
      var auth = root.firebase.auth();
      var user = auth && auth.currentUser;
      if (user && user.getIdToken) {
        return user.getIdToken().then(function (token) { done('token', token); });
      }
      if (!auth || typeof auth.onAuthStateChanged !== 'function') return null;
      return new Promise(function (resolve) {
        var stop = auth.onAuthStateChanged(function (next) {
          try { stop(); } catch (err) { /* ignore */ }
          if (next && next.getIdToken) {
            next.getIdToken().then(function (token) { done('token', token); resolve(); }, function () { resolve(); });
            return;
          }
          resolve();
        });
      });
    }).catch(function () { /* stay on the sign-in card */ });
  }

  /** The person who is signed in with Google on this browser, or null. The first answer takes a moment. */
  function whoIs(auth) {
    if (auth.currentUser) return Promise.resolve(auth.currentUser);
    return new Promise(function (resolve) {
      var stop = auth.onAuthStateChanged(function (user) {
        setTimeout(function () { stop(); }, 0);
        resolve(user || null);
      });
    });
  }

  /** The realtime database the classic dashboard uses, as the person who is signed in here. Its script is
   *  loaded the first time a page asks for it. Fails with 'signed out' when nobody is. */
  function database() {
    if (!enabled()) return Promise.reject(new Error('off'));
    return loadSdk().then(function () {
      if (!root.firebase.apps || !root.firebase.apps.length) root.firebase.initializeApp(CONFIG);
      return root.firebase.database ? null : script('database');
    }).then(function () {
      return whoIs(root.firebase.auth());
    }).then(function (user) {
      if (!user) throw new Error('signed out');
      return root.firebase.database();
    });
  }
  function signedIn() {
    try { return !!root.firebase.auth().currentUser; } catch (err) { return false; }
  }

  root.CrmGoogleSignIn = { enabled: enabled, cardHtml: cardHtml, start: start, restore: restore, database: database, signedIn: signedIn };
})(typeof window !== 'undefined' ? window : globalThis);
