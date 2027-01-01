/* Preview shell: fictional store, plain-English helpers, sandbox API optional. */
(function (root) {
  var KEY = (typeof root !== 'undefined' && root.CRM_LIVE_DESK === true) ? 'lvlupCrmLiveDeskV1' : 'lvlupCrmPreviewV1';
  var API_KEY = 'lvlupCrmApiBase';
  var TOKEN_KEY = 'lvlupCrmApiToken';
  var FB_KEY = 'lvlupCrmFirebaseIdToken';
  var MODE_KEY = 'lvlupCrmDataMode';
  var ENV_KEY = 'lvlupCrmEnvironment';
  var EMAIL_KEY = 'lvlupCrmAuthEmail';
  var OTP_KEY = 'lvlupCrmOtpPreview';
  var VIEW_AS_KEY = 'lvlupCrmViewAsFamily';
  var LIVE_API = 'https://lvlup-crm-api.mike-moh.workers.dev';
  var PROD_API = 'https://lvlup-crm-api-prod.mike-moh.workers.dev';

  function liveDesk() {
    return root.CRM_LIVE_DESK === true;
  }

  // Sample data is the default on preview pages. The live desk stays on the
  // production origin. Preview live mode uses the sandbox origin unless ?api=
  // or window.CRM_API_BASE names a host on the allowlist (including localhost).
  // ?testApi= saves an https://*.workers.dev origin in localStorage. While that
  // saved origin is set, the TEST COPY banner and noindex stay on.
  function currentEnvironment() {
    var query = '';
    try { query = new URLSearchParams(location.search).get('api') || ''; } catch (err) { /* ignore */ }
    var configured = root.CRM_API_BASE ? String(root.CRM_API_BASE) : '';
    if (root.CrmStaffEnv) {
      return root.CrmStaffEnv.resolve({
        mode: dataMode(),
        queryApi: query,
        configuredApi: configured,
      });
    }
    if (liveDesk()) return { name: 'production', api: PROD_API, sample: false, banner: false };
    if (dataMode() !== 'live') return { name: 'sample', api: '', sample: true, banner: false };
    return { name: 'sandbox', api: LIVE_API, sample: false, banner: true };
  }

  function liveApiBase() {
    var env = currentEnvironment();
    if (env.api) return env.api;
    if (liveDesk()) return PROD_API;
    return root.CrmStaffEnv ? root.CrmStaffEnv.SANDBOX_ORIGIN : LIVE_API;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    var sign = n < 0 ? '-' : '';
    var abs = Math.abs(n);
    var dollars = Math.floor(abs / 100).toLocaleString('en-US');
    var coins = String(abs % 100).padStart(2, '0');
    return sign + '$' + dollars + '.' + coins;
  }

  var LETTERS = { 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'ı': 'i', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'þ': 'th' };
  /** The words of a name without capitals, accents, and marks: the rule of nameWords in src/gn-words.ts, which the server searches with. */
  function nameWords(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().replace(/^([^,]+),\s*([^,]+)$/, '$2 $1').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’‘`.]/g, '').replace(/[øłđðıæœßþ]/g, function (one) { return LETTERS[one]; })
      .split(/[^\p{L}\p{N}]+/u).filter(function (word) { return word && !/^(jr|sr|ii|iii|mr|mrs|ms|dr)$/.test(word); });
  }
  /** Every typed word is somewhere in the text, in any order, so "Last, First" is the same as "First Last". */
  function nameFinds(text, typed) {
    var words = nameWords(typed);
    var all = nameWords(text).join(' ');
    return words.length > 0 && words.every(function (word) { return all.indexOf(word) >= 0; });
  }

  function schools() {
    if (root.CRM_PREVIEW && Array.isArray(root.CRM_PREVIEW.schools) && root.CRM_PREVIEW.schools.length) {
      return root.CRM_PREVIEW.schools;
    }
    return [
      { id: 'waunakee', name: 'Waunakee', brand: 'LVLUP', city: 'Waunakee, WI', partyBrand: 'lvlup' },
      { id: 'eastmad', name: 'East Madison', brand: 'LVLUP', city: 'Madison, WI', partyBrand: 'lvlup' },
      { id: 'verona', name: 'Verona', brand: 'LVLUP', city: 'Verona, WI', partyBrand: 'lvlup' },
      { id: 'deforest', name: 'DeForest', brand: 'LVLUP', city: 'DeForest, WI', partyBrand: 'lvlup' },
      { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'Go Ninja', city: 'Waunakee, WI', partyBrand: 'goninja' },
      { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'Go Ninja', city: 'Verona, WI', partyBrand: 'goninja' },
    ];
  }

  function school(id) {
    return schools().filter(function (row) { return row.id === id; })[0] || { id: id, name: id, city: '', brand: '', partyBrand: 'lvlup' };
  }

  function names() {
    var out = {};
    schools().forEach(function (row) { out[row.id] = row.name; });
    return out;
  }

  function people() {
    if (liveDesk()) return [];
    var preview = root.CRM_PREVIEW || { family: [], rosterExtra: [] };
    return (preview.family || []).concat(preview.rosterExtra || []);
  }

  function person(id) {
    var found = people().filter(function (row) { return row.id === id; })[0];
    if (found) return found;
    if (liveDesk()) return { id: id || '', first: '', last: '', school: '', role: 'student' };
    return (root.CRM_PREVIEW && root.CRM_PREVIEW.family && root.CRM_PREVIEW.family[0]) || { id: '', first: '', last: '', school: '' };
  }

  function hoursAgo(hours) {
    return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  }

  function sampleBookings(rules, today) {
    var classes = rules.classesForWeek(rules.mondayOf(today));
    function find(locationId, title) {
      return classes.filter(function (cls) {
        return cls.date === today && cls.locationId === locationId && cls.title === title;
      })[0] || null;
    }
    var rows = [];
    function add(personId, cls, status) {
      if (!cls) return;
      rows.push({ classId: cls.id, personId: personId, status: status, source: 'member' });
    }
    add('riley', find('waunakee', 'Beginners'), 'booked');
    add('casey', find('waunakee', 'Tigers'), 'waitlist');
    add('quinn', find('deforest', 'Beginners'), 'booked');
    add('blake', find('verona', 'Tigers'), 'booked');
    add('skyler', find('verona', 'Legacy') || find('verona', 'Black belt class'), 'waitlist');
    add('parker', find('eastmad', 'Mini Tigers'), 'booked');
    add('avery', find('goninjaW', 'Junior Ninjas'), 'booked');
    add('morgan', find('goninjaV', 'Little Ninjas'), 'waitlist');
    return rows;
  }

  function liveSeed() {
    var rules = root.CrmRules;
    var today = rules.chicagoToday();
    return {
      personId: '',
      staffSchool: 'waunakee',
      orders: [],
      bookings: [],
      scheduleState: { oneOffs: [], closures: [], seriesPatches: [], customSeries: [], checkins: [], liveSeries: [] },
      bookingDay: today,
      deskSeed: 0,
      eventSignups: [],
      parties: [],
      practiced: {},
      messages: [],
      card: null,
      upgrade: null,
      contacts: [],
      kiosk: null,
      checkins: [],
      paymentPreview: {},
      emailToggles: {},
      extraEvents: [],
      duplicated: [],
      desk: { initials: '', punch: null, history: [], done: {}, extras: [] },
    };
  }

  function seed() {
    if (liveDesk()) return liveSeed();
    var rules = root.CrmRules;
    var data = root.CRM_PREVIEW;
    var today = rules.chicagoToday();
    var dates = rules.partyDates(today);
    var clockIn = hoursAgo(2.75);
    return {
      personId: 'riley',
      staffSchool: 'waunakee',
      orders: [
        {
          id: 'local-hoodie',
          personId: 'riley',
          lines: [{ name: 'LVLUP Hoodie', variant: 'YM', qty: 1, lineCents: 4500 }],
          fulfillmentMethod: 'studio_pickup',
          pickupLocationId: 'waunakee',
          shippingAddress: null,
          shippingCents: 0,
          trackingNumber: null,
          fulfillmentStatus: 'ready_for_pickup',
          subtotalCents: 4500,
          totalCents: 4500,
        },
        {
          id: 'local-socks',
          personId: 'avery',
          lines: [{ name: 'Go Ninja Grip Socks', variant: 'S', qty: 1, lineCents: 1200 }],
          fulfillmentMethod: 'ship_to_home',
          pickupLocationId: null,
          shippingAddress: { line1: '100 Sample Lane', city: 'Waunakee', region: 'WI', postal: '53597' },
          shippingCents: 800,
          trackingNumber: 'SAMPLETRACK1',
          fulfillmentStatus: 'shipped',
          subtotalCents: 1200,
          totalCents: 2000,
        },
      ],
      bookings: sampleBookings(rules, today),
      scheduleState: { oneOffs: [], closures: [], seriesPatches: [], customSeries: [], checkins: [] },
      bookingDay: today,
      deskSeed: 2,
      eventSignups: [],
      parties: [
        { id: 'taken-sample', locationId: 'goninjaW', date: dates[0], time: '11:00', packageId: 'ninja', personId: 'other-sample', status: 'booked', label: 'Sample party' },
      ],
      practiced: {},
      messages: [
        { id: 'm1', author: 'studio', body: 'Riley, your hoodie is at the Waunakee front desk whenever you are in next.', readByFamily: false, readByStaff: true },
      ],
      card: { brand: 'Visa', exp: '08/28', token: 'sandbox-accept-preview' },
      upgrade: null,
      contacts: [
        { id: 'c1', personId: 'riley', kind: 'Emergency', name: 'Jordan Sample', relationship: 'Parent' },
        { id: 'c2', personId: 'riley', kind: 'Pickup', name: 'Alex Sample', relationship: 'Aunt' },
        { id: 'c3', personId: 'avery', kind: 'Emergency', name: 'Jordan Sample', relationship: 'Parent' },
        { id: 'c4', personId: 'quinn', kind: 'Emergency', name: 'Jordan Sample', relationship: 'Parent' },
      ],
      kiosk: null,
      checkins: [],
      paymentPreview: {},
      emailToggles: {},
      extraEvents: [],
      duplicated: [],
      desk: {
        initials: 'AM',
        punch: {
          locationId: 'waunakee',
          initials: 'AM',
          inAt: clockIn,
          outAt: null,
          onBreak: false,
          breakStartedAt: null,
          breakMinutes: 0,
          demo: true,
        },
        history: [
          { id: 'h1', locationId: 'waunakee', initials: 'AM', date: '2026-11-16', inAt: '2026-11-16T14:00:00.000Z', outAt: '2026-11-16T18:00:00.000Z', breakMinutes: 15 },
        ],
        done: {
          waunakee: {
            'daily-open': { at: hoursAgo(2.4), initials: 'AM' },
            'daily-bathroom': { at: hoursAgo(2.2), initials: 'AM' },
            'daily-floor': { at: hoursAgo(2.0), initials: 'AM' },
          },
        },
        extras: [],
      },
      today: today,
    };
  }

  var KEEP = ['personId', 'staffSchool', 'schoolScope', 'orders', 'bookings', 'bookingDay', 'deskSeed', 'eventSignups', 'parties', 'practiced', 'messages', 'card', 'upgrade', 'contacts', 'kiosk', 'checkins', 'paymentPreview', 'emailToggles', 'extraEvents', 'eventEdits', 'duplicated', 'desk', 'studio', 'growth', 'referralDesk', 'productivity', 'waivers', 'pulse', 'rankLedger', 'privateLessonClasses', 'blackBeltProgress'];

  function load() {
    var base = seed();
    try {
      var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && typeof saved === 'object') {
        KEEP.forEach(function (key) {
          if (key === 'bookings' || key === 'bookingDay' || key === 'desk' || key === 'deskSeed') return;
          if (saved[key] != null) base[key] = saved[key];
        });
        if (saved.deskSeed === base.deskSeed && saved.desk) base.desk = saved.desk;
        if (saved.bookingDay === base.bookingDay && Array.isArray(saved.bookings) && saved.bookings.length && saved.deskSeed === base.deskSeed) {
          base.bookings = saved.bookings;
          base.bookingDay = saved.bookingDay;
        }
      }
    } catch (err) { /* sample data stays */ }
    if (base.desk && base.desk.punch && !base.desk.punch.outAt && base.desk.punch.demo) {
      base.desk.punch.inAt = hoursAgo(2.75);
      base.desk.punch.onBreak = false;
      base.desk.punch.breakStartedAt = null;
    }
    base.today = root.CrmRules.chicagoToday();
    base.bookingDay = base.bookingDay || base.today;
    return base;
  }

  function save(state) {
    var copy = {};
    KEEP.forEach(function (key) { copy[key] = state[key]; });
    try { localStorage.setItem(KEY, JSON.stringify(copy)); } catch (err) { /* private mode */ }
  }

  function reset() {
    try { localStorage.removeItem(KEY); } catch (err) { /* ignore */ }
    return seed();
  }

  function apiBase() {
    try { return sessionStorage.getItem(API_KEY) || ''; } catch (err) { return ''; }
  }

  function token() {
    try {
      // Google sign-in stores the Firebase ID token separately from a sandbox
      // session token. Live desk reads must treat either one as signed in.
      return sessionStorage.getItem(FB_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
    } catch (err) { return ''; }
  }

  function firebaseIdToken() {
    try { return sessionStorage.getItem(FB_KEY) || ''; } catch (err) { return ''; }
  }

  function setFirebaseIdToken(value) {
    try {
      if (value) sessionStorage.setItem(FB_KEY, value);
      else sessionStorage.removeItem(FB_KEY);
    } catch (err) { /* ignore */ }
  }

  function chooseBearer(firebaseToken, sessionToken) {
    var firebase = String(firebaseToken || '').trim();
    if (firebase) return firebase;
    return String(sessionToken || '').trim();
  }

  function isFirebaseIdToken(value) {
    var parts = String(value || '').trim().split('.');
    return parts.length === 3 && parts.every(function (part) { return part.length > 0; });
  }

  function setApi(base, bearer) {
    try {
      if (base) sessionStorage.setItem(API_KEY, String(base).replace(/\/$/, ''));
      else sessionStorage.removeItem(API_KEY);
      if (bearer) sessionStorage.setItem(TOKEN_KEY, bearer);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (err) { /* ignore */ }
  }

  function dataMode() {
    if (liveDesk()) return 'live';
    try { return sessionStorage.getItem(MODE_KEY) === 'live' ? 'live' : 'demo'; }
    catch (err) { return 'demo'; }
  }

  // Which Authorize.net merchant account a school's drafts land on. Mirrors
  // MERCHANT_ROUTES in crm/src/billing.ts — KEEP IN SYNC. Six accounts:
  // each Go Ninja school drafts on its own. DeForest is its own.
  var MERCHANT_ROUTES = {
    waunakee: 'waunakee',
    eastmad: 'eastmad',
    verona: 'verona',
    deforest: 'deforest',
    goninjaW: 'goninja_waunakee',
    goninjaV: 'goninja_verona'
  };
  function merchantAccountFor(locationId) {
    var id = String(locationId || '');
    return MERCHANT_ROUTES[id] || id || null;
  }

  // Public Accept.js config: a sandbox PUBLIC client key + api login id (NOT the
  // transaction key). These values are safe to expose. Two shapes are supported:
  //   window.CRM_ACCEPT = { clientKey, apiLoginId }                 (single account)
  //   window.CRM_ACCEPT = { default: {clientKey, apiLoginId},       (six accounts)
  //                         byAccount: { waunakee:{...}, eastmad:{...},
  //                                      verona:{...}, deforest:{...},
  //                                      goninja_waunakee:{...}, goninja_verona:{...} } }
  // A card MUST be tokenized with the keys of the SAME account it will be vaulted
  // into, so pass the member's merchant account id (from merchantAccountFor). Left
  // unset, the Change card box falls back to the fixture token so preview works.
  function acceptConfig(merchantLocationId) {
    var cfg = root.CRM_ACCEPT;
    if (!cfg || typeof cfg !== 'object') return null;
    var picked = cfg;
    if (cfg.byAccount || cfg.default) {
      var acct = merchantLocationId ? merchantAccountFor(merchantLocationId) : null;
      picked = (acct && cfg.byAccount && cfg.byAccount[acct]) || cfg.default || null;
    }
    if (!picked || typeof picked !== 'object') return null;
    var clientKey = String(picked.clientKey || '').trim();
    var apiLoginId = String(picked.apiLoginId || picked.apiLoginID || '').trim();
    if (!clientKey || !apiLoginId) return null;
    return { clientKey: clientKey, apiLoginId: apiLoginId };
  }

  function setDataMode(mode) {
    if (liveDesk()) mode = 'live';
    try {
      if (mode === 'live') {
        sessionStorage.setItem(MODE_KEY, 'live');
        var env = currentEnvironment();
        sessionStorage.setItem(ENV_KEY, env.name);
        if (env.api) sessionStorage.setItem(API_KEY, env.api);
        else sessionStorage.removeItem(API_KEY);
      } else {
        sessionStorage.setItem(MODE_KEY, 'demo');
        sessionStorage.setItem(ENV_KEY, 'sample');
        sessionStorage.removeItem(API_KEY);
      }
    } catch (err) { /* ignore */ }
  }

  function authEmail() {
    try { return sessionStorage.getItem(EMAIL_KEY) || ''; } catch (err) { return ''; }
  }

  function previewCode() {
    try { return sessionStorage.getItem(OTP_KEY) || ''; } catch (err) { return ''; }
  }

  function viewAsFamilyId() {
    var fromQuery = '';
    try { fromQuery = new URLSearchParams(location.search).get('viewAsFamily') || ''; } catch (err) { fromQuery = ''; }
    if (fromQuery) {
      try { sessionStorage.setItem(VIEW_AS_KEY, fromQuery); } catch (err) { /* ignore */ }
      return fromQuery;
    }
    try { return sessionStorage.getItem(VIEW_AS_KEY) || ''; } catch (err) { return ''; }
  }

  function firebaseUser() {
    try {
      return root.firebase && root.firebase.auth && root.firebase.auth().currentUser;
    } catch (err) { return null; }
  }

  function refreshFirebaseIdToken(force) {
    var user = firebaseUser();
    if (!user || typeof user.getIdToken !== 'function') return Promise.resolve(firebaseIdToken());
    return user.getIdToken(!!force).then(function (value) {
      if (value) setFirebaseIdToken(value);
      return value || firebaseIdToken();
    }).catch(function () { return firebaseIdToken(); });
  }

  function sendApi(path, options, retried) {
    options = options || {};
    var headers = { accept: 'application/json' };
    if (options.body != null) headers['content-type'] = 'application/json';
    var bearer = chooseBearer(firebaseIdToken(), token());
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    var family = viewAsFamilyId();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(family)) {
      headers['x-crm-view-as-family'] = family;
    }
    return fetch(liveApiBase() + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body == null ? undefined : JSON.stringify(options.body),
    }).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (err) { body = null; }
        var out = { ok: res.ok, status: res.status, body: body, offline: false, demo: false };
        if (res.status === 401 && !retried && firebaseUser()) {
          return refreshFirebaseIdToken(true).then(function () { return sendApi(path, options, true); });
        }
        return out;
      });
    }).catch(function () {
      return { ok: false, status: 0, body: null, offline: true, demo: false };
    });
  }

  function api(path, options) {
    options = options || {};
    if (dataMode() !== 'live') return Promise.resolve({ ok: false, status: 0, body: null, offline: false, demo: true });
    var send = function () { return refreshFirebaseIdToken(false).then(function () { return sendApi(path, options, false); }); };
    // A page left open while a newer one was published does not move money.
    return root.CrmVersion ? root.CrmVersion.guard(path, options, send) : send();
  }

  if (liveDesk() && typeof root.setInterval === 'function') {
    root.setInterval(function () { refreshFirebaseIdToken(false); }, 45 * 60 * 1000);
  }

  function signCard(kind) {
    if (dataMode() !== 'live') return '';
    var email = authEmail();
    if (firebaseIdToken() || token()) {
      var how = firebaseIdToken()
        ? 'Firebase ID token. Local tokens stay off.'
        : 'Sandbox session token. A Firebase ID token replaces it when you paste one.';
      if (liveDesk()) return '<div class="card sign-card"><h3>Signed in</h3><p>' + esc(email || 'Your Google account') + '</p><button type="button" class="big" data-act="sign-out">Sign out</button></div>';
      return '<div class="card sign-card"><h3>Signed in</h3><p>' + esc(email || 'Token saved in this browser tab.') + '</p><p class="meta">' + esc(how) + ' Nothing is charged.</p>' +
        '<button type="button" class="big" data-act="sign-out">Sign out</button></div>';
    }
    if (liveDesk()) {
      if (root.CrmGoogleSignIn) return root.CrmGoogleSignIn.cardHtml(esc);
      return '<div class="card sign-card"><h3>Sign in</h3><p>Use the same Google account as the staff dashboard.</p></div>';
    }
    var desk = kind === 'staff'
      ? '<p class="meta">Staff sign-in sends a Firebase ID token. Local tokens stay off. Charges stay off.</p>'
      : '<label class="checkline"><input id="auth-desk" type="checkbox"> I work at the front desk</label>';
    return '<div class="card sign-card"><h3>Sign in</h3><p>Demo mode stays available and does not call the API. For a live call, paste a Firebase ID token from the email-link sign-in. The sandbox code below is only a demo session.</p>' +
      '<div class="stack"><label>Firebase ID token<input id="auth-firebase" type="password" autocomplete="off" placeholder="Paste a Firebase ID token"></label>' +
      '<button type="button" class="big primary" data-act="auth-firebase">Use Firebase ID token</button>' +
      '<button type="button" class="big" data-act="auth-firebase-user">Use the Firebase sign-in already in this browser</button></div>' +
      '<p class="meta">Sandbox session. Email delivery is off, so a code shows here when the API offers one.</p>' +
      '<div class="stack"><label>Email<input id="auth-email" type="email" autocomplete="username" value="' + esc(email) + '" placeholder="you@example.test"></label>' +
      '<button type="button" class="big" data-act="auth-otp">Email me a sandbox code</button>' +
      '<label>Code<input id="auth-code" inputmode="text" autocomplete="one-time-code" value="' + esc(previewCode()) + '" placeholder="Sandbox code"></label>' +
      desk +
      '<button type="button" class="big" data-act="auth-code">Sign in with sandbox code</button>' +
      '<label>Session token<input id="auth-token" type="password" autocomplete="off" placeholder="Paste a bearer token"></label>' +
      '<button type="button" class="big" data-act="auth-token">Use token</button></div></div>';
  }

  function liveNote(text) {
    if (dataMode() !== 'live' || !text) return '';
    return '<div class="note live-note" role="status">' + esc(text) + '</div>';
  }

  function rememberEmail(email) {
    try { if (email) sessionStorage.setItem(EMAIL_KEY, email); } catch (err) { /* ignore */ }
  }

  function applyFirebaseIdToken(raw, done) {
    var value = String(raw || '').trim();
    if (!isFirebaseIdToken(value)) {
      done('bad', 'That is not a Firebase ID token. Demo mode still works, and you can paste the token from the email-link sign-in.');
      return;
    }
    setFirebaseIdToken(value);
    setApi(liveApiBase(), '');
    api('/v1/me').then(function (res) {
      if (res.demo) { done('ok', 'Firebase ID token saved. Demo mode is on, so this page is still the sample studio.'); return; }
      if (res.offline) {
        done('bad', liveDesk() ? 'You are signed in, but the CRM is not answering. Try again in a minute.' : 'Token saved, but the API is offline. Demo mode still works.');
        return;
      }
      if (!res.ok) {
        done('bad', liveDesk()
          ? 'That Google sign-in was not accepted for the staff CRM.'
          : 'That Firebase ID token was not accepted. The sample studio stays on screen.');
        return;
      }
      if (res.body && res.body.email) rememberEmail(res.body.email);
      if (liveDesk()) { done('ok', 'Signed in.'); return; }
      var families = res.body && res.body.familyIds && res.body.familyIds.length;
      done('ok', families ? 'Signed in. Family access comes from the verified email. Nothing was charged.' : 'Signed in with the Firebase ID token. Nothing was charged.');
    });
  }

  function handleAuthAct(act, done) {
    if (act === 'sign-out') {
      setApi(dataMode() === 'live' ? liveApiBase() : '', '');
      setFirebaseIdToken('');
      try { sessionStorage.removeItem(EMAIL_KEY); sessionStorage.removeItem(OTP_KEY); } catch (err) { /* ignore */ }
      done('ok', liveDesk() ? 'Signed out.' : 'Signed out. Demo mode still works. Nothing was charged.');
      return true;
    }
    if (act === 'auth-firebase' || act === 'auth-firebase-user') {
      var applyFirebase = applyFirebaseIdToken;
      if (act === 'auth-firebase-user') {
        var current = null;
        try {
          current = root.firebase && root.firebase.auth && root.firebase.auth().currentUser;
        } catch (err) { current = null; }
        if (!current || !current.getIdToken) {
          done('bad', 'No Firebase sign-in is on this page. Paste an ID token, or stay in Demo.');
          return true;
        }
        current.getIdToken().then(applyFirebase, function () {
          done('bad', 'The Firebase sign-in on this page did not return an ID token. Paste one, or stay in Demo.');
        });
        return true;
      }
      var firebaseBox = document.getElementById('auth-firebase');
      applyFirebase(firebaseBox && firebaseBox.value);
      return true;
    }
    if (act === 'auth-otp') {
      var emailEl = document.getElementById('auth-email');
      var email = (emailEl && emailEl.value || '').trim();
      api('/v1/auth/otp', { method: 'POST', body: { email: email } }).then(function (res) {
        if (res.offline) { done('bad', 'The sandbox API is offline. Demo mode still works, and you can paste a token when it is back.'); return; }
        if (!res.ok || !res.body || !res.body.previewCode) {
          var missing = res.body && res.body.error && res.body.error.message;
          done('bad', missing || 'Sandbox sign-in is not on this API yet. Paste a session token, or keep browsing the public catalog.');
          return;
        }
        rememberEmail(res.body.email || email);
        try { sessionStorage.setItem(OTP_KEY, res.body.previewCode); } catch (err) { /* ignore */ }
        done('ok', 'Email was not sent. Delivery is off. Your sandbox code is ' + res.body.previewCode + '.');
      });
      return true;
    }
    if (act === 'auth-code') {
      var emailBox = document.getElementById('auth-email');
      var codeBox = document.getElementById('auth-code');
      var deskBox = document.getElementById('auth-desk');
      var desk = deskBox ? !!deskBox.checked : true;
      api('/v1/auth/session', {
        method: 'POST',
        body: {
          email: (emailBox && emailBox.value || authEmail()).trim(),
          code: (codeBox && codeBox.value || '').trim(),
          desk: desk,
        },
      }).then(function (res) {
        if (res.offline) { done('bad', 'The sandbox API is offline. Nothing was charged.'); return; }
        if (!res.ok || !res.body || !res.body.token) {
          var message = res.body && res.body.error && res.body.error.message;
          done('bad', message || 'Sign-in did not start a session. Paste a bearer token if you have one. The catalog stays public.');
          return;
        }
        setApi(LIVE_API, res.body.token);
        rememberEmail(res.body.email || '');
        try { sessionStorage.removeItem(OTP_KEY); } catch (err) { /* ignore */ }
        done('ok', 'Signed in to the live sandbox. Charges stay off.');
      });
      return true;
    }
    if (act === 'auth-token') {
      var tokenBox = document.getElementById('auth-token');
      var bearer = (tokenBox && tokenBox.value || '').trim();
      if (!bearer) { done('bad', 'Paste a session token first.'); return true; }
      setApi(LIVE_API, bearer);
      api('/v1/me').then(function (res) {
        if (res.offline) { done('bad', 'Token saved, but the sandbox API is offline.'); return; }
        if (!res.ok) {
          done('bad', 'That token was not accepted. Protected pages stay on the sample studio.');
          return;
        }
        if (res.body && res.body.email) rememberEmail(res.body.email);
        done('ok', 'Signed in. Charges stay off.');
      });
      return true;
    }
    return false;
  }

  var ICONS = {
    home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z"/>',
    calendar: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/>',
    schedule: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M8 3v4M16 3v4M3.5 10h17M8 14h3M13 14h3M8 17.5h3"/>',
    events: '<path d="M5 8.5A2.5 2.5 0 0 1 7.5 6h9A2.5 2.5 0 0 1 19 8.5V10a2 2 0 0 0 0 4v1.5A2.5 2.5 0 0 1 16.5 18h-9A2.5 2.5 0 0 1 5 15.5V14a2 2 0 0 0 0-4z"/><path d="M12 8v8"/>',
    bag: '<path d="M6 8h12l-1 12H7L6 8z"/><path d="M9 8V7a3 3 0 0 1 6 0v1"/>',
    play: '<path d="M9 7.5v9l8-4.5-8-4.5z"/>',
    grid: '<rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/>',
    pin: '<path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z"/><circle cx="12" cy="10" r="2.2"/>',
    check: '<path d="M5 12.5 9.2 17 19 7"/>',
    alert: '<path d="M12 4 3 19h18L12 4z"/><path d="M12 10v4M12 16.5h.01"/>',
    truck: '<path d="M3 7h11v10H3zM14 11h4l3 3v3h-7z"/><circle cx="7" cy="18" r="1.6"/><circle cx="18" cy="18" r="1.6"/>',
    store: '<path d="M4 10 6 4h12l2 6"/><path d="M4 10h16v9H4z"/><path d="M10 19v-5h4v5"/>',
    users: '<path d="M16 20v-1.2a3.2 3.2 0 0 0-3.2-3.2H8.2A3.2 3.2 0 0 0 5 18.8V20"/><circle cx="10.5" cy="8" r="2.6"/><path d="M19 20v-1.1a2.8 2.8 0 0 0-2.2-2.7"/><circle cx="16.5" cy="8.5" r="2"/>',
    person: '<circle cx="12" cy="8" r="3"/><path d="M6.5 19c.8-3.2 2.8-4.8 5.5-4.8s4.7 1.6 5.5 4.8"/>',
    card: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18"/>',
    message: '<path d="M5 6h14a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9l-4 3v-3H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z"/>',
    compose: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>',
    send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    star: '<path d="m12 3 2.2 4.6 5 .7-3.6 3.5.9 5.1L12 14.8 7.5 17l.9-5.1L4.8 8.3l5-.7z"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    radar: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12 18 7.5"/><circle cx="12" cy="12" r="1.2"/>',
    lessons: '<circle cx="9" cy="8" r="2.6"/><path d="M4.5 19c.6-3 2.4-4.6 4.5-4.6s3.9 1.6 4.5 4.6"/><path d="M15 7h5v9h-5z"/><path d="M16.5 10h2"/>',
    pulse: '<path d="M4 12h3l2-5 3 10 2-5h6"/>',
    leads: '<circle cx="10" cy="8" r="2.6"/><path d="M5 19c.7-3.1 2.6-4.7 5-4.7s4.3 1.6 5 4.7"/><path d="M18 8v6M15 11h6"/>',
    requests: '<path d="M4 8h16v11H4z"/><path d="M4 8 12 13 20 8"/><path d="M8 4h8"/>',
    families: '<path d="M4 11 12 5l8 6v8H4z"/><path d="M10 19v-5h4v5"/>',
    referrals: '<circle cx="7" cy="12" r="2.2"/><circle cx="17" cy="7" r="2.2"/><circle cx="17" cy="17" r="2.2"/><path d="M9 11.2 15 8.2M9 12.8 15 15.8"/>',
    plans: '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6M9 13h6M9 17h3"/>',
    tag: '<path d="M4 12V5h7l9 9-7 7-9-9z"/><circle cx="8.2" cy="8.2" r="1.1"/>',
    door: '<path d="M6 20V5.5A1.5 1.5 0 0 1 7.5 4h9A1.5 1.5 0 0 1 18 5.5V20"/><path d="M4 20h16"/><circle cx="14.5" cy="12" r="0.8"/>',
    billing: '<path d="M7 3h10v18l-2-1.4L13 21l-2-1.4L9 21l-2-1.4L5 21V3z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
    chart: '<path d="M4 19h16M7 16v-5M12 16V8M17 16v-3"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v5l3 2"/>',
    spark: '<path d="M12 3v4M12 17v4M4.9 6.5l2.8 2.8M16.3 14.7l2.8 2.8M3 12h4M17 12h4M4.9 17.5l2.8-2.8M16.3 9.3l2.8-2.8"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    cake: '<path d="M4 21h16v-8H4zM4 17h16M8 13V9M12 13V9M16 13V9M8 6V5M12 6V5M16 6V5"/>',
    tent: '<path d="M12 3 2 21h20zM12 11l-5 10M12 11l5 10"/>',
    moon: '<path d="M20 14A8 8 0 1 1 10 4a7 7 0 0 0 10 10z"/>',
    kids: '<path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-4 3-7 7-7s7 3 7 7M17 11a3 3 0 1 0 0-6M22 20c0-3-2-5-5-6"/>',
  };

  function logo(kind) {
    if (kind === 'white') return '<img class="brand-logo" src="../../images/lvlup-logo-white.png" alt="LVLUP Martial Arts">';
    if (kind === 'go') return '<img class="go-mark" src="../../images/goninja-logo.png" alt="Go Ninja">';
    if (kind === 'mark') return '<img class="brand-logo" src="../../images/lvlup-logo.png" alt="LVLUP Martial Arts">';
    return '<img class="brand-mark" src="../../images/lvlup-logo.png" alt="LVLUP Martial Arts">';
  }

  function icon(name) {
    return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || ICONS.spark) + '</svg>';
  }

  function testCopyBanner() {
    if (!currentEnvironment().banner) return '';
    return '<p class="test-copy-banner" role="status">TEST COPY</p>';
  }

  function viewAsFamilyControl() {
    var current = '';
    try { current = viewAsFamilyId(); } catch (err) { current = ''; }
    return '<form class="view-as-family" data-act="view-as-family" action="member.html">' +
      '<label>View as family <input name="viewAsFamily" value="' + esc(current) + '" placeholder="Family id" autocomplete="off"></label>' +
      '<button type="submit">Open as family</button>' +
      '</form>';
  }

  function header(mode) {
    var memberOn = mode === 'member' ? ' on' : '';
    var staffOn = mode === 'staff' ? ' on' : '';
    var live = dataMode() === 'live';
    if (liveDesk()) {
      if (mode === 'staff' && document.documentElement && document.documentElement.getAttribute && document.documentElement.getAttribute('data-side') === 'goninja') {
        return '<div class="utility"><div class="brand-row">' + logo('go') + '</div><strong class="live-desk-title">Go Ninja Staff CRM</strong></div>';
      }
      return '<div class="utility">' +
        '<div class="brand-row">' + logo('mark') + '</div>' +
        '<strong class="live-desk-title">LVLUP Staff CRM</strong>' +
        '</div>';
    }
    return testCopyBanner() + '<div class="utility">' +
      '<div class="brand-row">' + logo('mark') + '</div>' +
      '<div class="mode data-mode" role="group" aria-label="Data">' +
      '<button type="button" class="' + (live ? '' : 'on') + '" data-act="data-mode" data-mode="demo" aria-pressed="' + (live ? 'false' : 'true') + '">Demo</button>' +
      '<button type="button" class="' + (live ? 'on' : '') + '" data-act="data-mode" data-mode="live" aria-pressed="' + (live ? 'true' : 'false') + '">Live</button>' +
      '</div>' +
      '<div class="mode" role="group" aria-label="Preview">' +
      '<a class="' + memberOn.trim() + '" href="member.html" title="Member app">Member</a>' +
      '<a class="' + staffOn.trim() + '" href="staff.html" title="Staff desk">Staff</a>' +
      '</div></div>' +
      (mode === 'staff'
        ? '<p class="preview-sites staff-preview-note" role="note">Practice studio. Changes stay in this browser. Nothing is charged or sent.</p>'
        : '<p class="preview-sites" role="note">This sample studio lives on staff.lvlupma.com only. It is not shared with lvlupma.com/members/crm-preview. Those are separate sites. For a staff-to-parent test, open the member app at staff.lvlupma.com/crm/preview/member.html. On this host, the member app and the staff desk share one sample studio in this browser.</p>') +
      (mode === 'member' ? viewAsFamilyControl() : '');
  }

  function toast(item) {
    if (!item) return '';
    var role = item.tone === 'bad' ? 'alert' : 'status';
    return '<div class="toast toast-float ' + esc(item.tone || 'ok') + '" role="' + role + '"><span>' + esc(item.text) + '</span><button type="button" data-act="toast-off">OK</button></div>';
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('submit', function (ev) {
      var form = ev.target;
      if (!form || !form.getAttribute || form.getAttribute('data-act') !== 'view-as-family') return;
      ev.preventDefault();
      var input = form.querySelector('input[name="viewAsFamily"]');
      var id = input ? String(input.value || '').trim() : '';
      try {
        if (id) sessionStorage.setItem(VIEW_AS_KEY, id);
        else sessionStorage.removeItem(VIEW_AS_KEY);
      } catch (err) { /* ignore */ }
      try {
        var url = new URL(location.href);
        if (id) url.searchParams.set('viewAsFamily', id);
        else url.searchParams.delete('viewAsFamily');
        location.href = url.toString();
      } catch (err) { /* ignore */ }
    }, true);
  }

  function membershipHoldHtml(hold) {
    if (!hold) return '';
    if (root.CrmHoldSheet) return root.CrmHoldSheet.statusHtml(hold, esc);
    var when = hold.indefinite ? esc(hold.startOn || '') + ' · Indefinite' : esc(hold.startOn || '') + ' through ' + esc(hold.endOn || '');
    return '<article class="card"><strong>On hold</strong><p class="meta">' + when + (hold.reason ? ' · ' + esc(hold.reason) : '') + '</p></article>';
  }

  root.CrmUi = {
    esc: esc,
    money: money,
    school: school,
    schools: schools,
    names: names,
    nameWords: nameWords,
    nameFinds: nameFinds,
    people: people,
    person: person,
    seed: seed,
    load: load,
    save: save,
    reset: reset,
    apiBase: apiBase,
    token: token,
    firebaseIdToken: firebaseIdToken,
    setFirebaseIdToken: setFirebaseIdToken,
    applyFirebaseIdToken: applyFirebaseIdToken,
    chooseBearer: chooseBearer,
    isFirebaseIdToken: isFirebaseIdToken,
    setApi: setApi,
    dataMode: dataMode,
    setDataMode: setDataMode,
    environment: currentEnvironment,
    acceptConfig: acceptConfig,
    merchantAccountFor: merchantAccountFor,
    liveApi: function () { return liveApiBase(); },
    api: api,
    refreshFirebaseIdToken: refreshFirebaseIdToken,
    signCard: signCard,
    liveNote: liveNote,
    handleAuthAct: handleAuthAct,
    header: header,
    icon: icon,
    logo: logo,
    toast: toast,
    membershipHoldHtml: membershipHoldHtml,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
