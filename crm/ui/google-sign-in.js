/* Google sign-in for the staff desk.
   Same Firebase project as the HQ dashboard (lvlup-members-app).
   The popup stays off until CRM_GOOGLE_SIGNIN_ENABLED is true, or until a
   localhost preview adds ?googleSignIn=1. Google’s own 2-step is the only
   extra check. This app does not email a login code. */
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

  function enabled() {
    if (root.CRM_GOOGLE_SIGNIN_ENABLED === true) return true;
    try {
      var host = location.hostname;
      var local = host === 'localhost' || host === '127.0.0.1';
      return local && /(?:[?&])googleSignIn=1(?:&|$)/.test(location.search || '');
    } catch (err) {
      return false;
    }
  }

  function loadSdk() {
    if (root.firebase && root.firebase.auth) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var app = document.createElement('script');
      app.src = 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js';
      app.onload = function () {
        var auth = document.createElement('script');
        auth.src = 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth-compat.js';
        auth.onload = function () { resolve(); };
        auth.onerror = function () { reject(new Error('auth')); };
        document.head.appendChild(auth);
      };
      app.onerror = function () { reject(new Error('app')); };
      document.head.appendChild(app);
    });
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
        done('bad', 'Google did not return a sign-in. Nothing was charged.');
        return null;
      }
      return user.getIdToken().then(function (token) {
        done('token', token);
      });
    }).catch(function () {
      done('bad', 'Google sign-in did not finish. The sample desk stays on screen. Nothing was charged.');
    });
  }

  root.CrmGoogleSignIn = { enabled: enabled, cardHtml: cardHtml, start: start };
})(typeof window !== 'undefined' ? window : globalThis);
