/* Public party RSVP page and the private host page.
 * Sample data unless a permitted api origin or ?testApi= is set.
 * A live API error stays an error.
 */
(function (root) {
  var parties = window.CrmParties;
  var params = new URLSearchParams(location.search);
  var mode = document.body.getAttribute('data-app');
  var app = document.getElementById('app');
  var ui = { error: '', done: null, childName: '', childAge: '', parentName: '', email: '', allergyNote: '', signerName: '', waiverAccepted: false, initials: {}, checks: {}, signMethod: 'drawn', busy: false };
  var liveRow = null;
  var liveError = '';

  function qs(name) { try { return params.get(name) || ''; } catch (err) { return ''; } }
  function permittedApi(origin) { try { return !!(root.CrmStaffEnv && root.CrmStaffEnv.permitted(origin)); } catch (err) { return false; } }

  function resolvedApi() {
    var queryApi = qs('api');
    if (queryApi && permittedApi(queryApi)) return queryApi;
    try {
      if (root.CrmStaffEnv && typeof root.CrmStaffEnv.resolve === 'function') {
        var env = root.CrmStaffEnv.resolve({ mode: 'live', queryApi: queryApi });
        if (env && env.api && permittedApi(env.api) && (qs('testApi') || root.CrmStaffEnv.testApi())) return env.api;
      }
    } catch (err) { /* sample */ }
    var stored = '';
    try { stored = root.CrmStaffEnv && root.CrmStaffEnv.testApi ? root.CrmStaffEnv.testApi() : ''; } catch (err) { stored = ''; }
    if (stored && permittedApi(stored) && (qs('testApi') || stored)) {
      if (qs('testApi') || qs('api')) return stored;
    }
    return '';
  }

  var api = resolvedApi() || qs('api');
  var live = !!api && permittedApi(api);

  function readBody(r) {
    return r.json().then(function (body) {
      if (!r.ok) {
        var message = (body && body.error && body.error.message) || 'The party API returned an error.';
        throw new Error(message);
      }
      return body;
    });
  }
  function apiGet(path) { return fetch(api + path).then(readBody); }
  function apiPost(path, body) {
    return fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(readBody);
  }

  function liveGuest(page) {
    return {
      id: page.slug,
      slug: page.slug,
      brand: page.brand || 'goninja',
      locationId: page.locationId,
      date: page.date,
      time: page.time,
      when: page.when,
      schoolName: page.schoolName,
      childFirst: page.childFirst,
      childLast: page.childLast || '',
      title: page.title || '',
      childAge: page.age,
      guestCapacity: page.capacity || 25,
      spotsLeft: page.spotsLeft,
      publicUrl: page.publicUrl,
      fullPolicy: 'waitlist',
      hostViewDays: 7,
      guests: [],
      live: true,
    };
  }

  function liveHost(host, token) {
    var guests = (host.guests || []).map(function (row, i) {
      return {
        id: 'live-' + i,
        childFirst: row.childFirst,
        childLast: row.childLast || '',
        age: row.age,
        status: 'rsvp',
        waiverAccepted: row.waiver === 'signed' || row.waiver === 'not_required',
        allergyNote: '',
        rsvpedAt: new Date().toISOString(),
      };
    });
    return {
      id: token,
      slug: host.slug || '',
      brand: host.brand || 'goninja',
      locationId: host.locationId,
      date: host.date,
      time: host.time,
      when: host.when,
      schoolName: host.schoolName,
      childFirst: host.childFirst || '',
      childLast: host.childLast || '',
      title: host.title || '',
      guestCapacity: host.capacity || 25,
      spotsLeft: host.spotsLeft,
      publicUrl: host.shareUrl,
      hostToken: token,
      hostViewDays: 7,
      guests: guests,
      live: true,
    };
  }

  function party() {
    if (live) return liveRow;
    if (mode === 'party-host') return parties.findToken(params.get('token') || '');
    return parties.findSlug((params.get('slug') || 'averysample').toLowerCase());
  }

  function overlay(row) {
    if (!row) return row;
    if (row.live) return row;
    var extras = [];
    try { extras = JSON.parse(sessionStorage.getItem('lvlupPartyRsvpExtras') || '[]'); } catch (err) { extras = []; }
    var mine = extras.filter(function (item) { return item.partyId === row.id && item.status !== 'cancelled'; });
    var cancelled = {};
    extras.forEach(function (item) { if (item.partyId === row.id && item.status === 'cancelled') cancelled[item.id] = true; });
    var guests = (row.guests || []).filter(function (item) { return !cancelled[item.id]; }).concat(mine);
    return Object.assign({}, row, { guests: guests });
  }

  function saveExtra(row) {
    var extras = [];
    try { extras = JSON.parse(sessionStorage.getItem('lvlupPartyRsvpExtras') || '[]'); } catch (err) { extras = []; }
    var next = extras.filter(function (item) { return item.id !== row.id; });
    next.push(row);
    sessionStorage.setItem('lvlupPartyRsvpExtras', JSON.stringify(next));
  }

  function readForm(form) {
    var data = {};
    ['childName', 'childAge', 'parentName', 'email', 'allergyNote', 'signerName'].forEach(function (key) {
      var field = form.elements[key];
      data[key] = field ? field.value : '';
      ui[key] = data[key];
    });
    var box = form.elements.waiverAccepted;
    ui.waiverAccepted = !!(box && box.checked);
    data.waiverAccepted = ui.waiverAccepted;
    ui.initials = {};
    ui.checks = {};
    Array.prototype.forEach.call(form.elements, function (field) {
      var name = field.name || '';
      if (name.indexOf('initial-') === 0) ui.initials[name.slice(8)] = field.value;
      if (name.indexOf('check-') === 0) ui.checks[name.slice(6)] = !!field.checked;
    });
    data.initials = ui.initials;
    data.checks = ui.checks;
    return data;
  }

  function signGuest(row, data, drawn) {
    var lib = window.CrmWaivers;
    if (!lib) return { error: 'Waiver library did not load.' };
    var name = String(data.childName || '').trim();
    try {
      var result = lib.signGroup({
        guardianName: String(data.parentName || '').trim(),
        relationship: 'Parent',
        method: drawn ? 'drawn' : 'typed',
        signature: data.signerName,
        points: lib._padPoints || [],
        signatureImage: drawn ? lib.padImage() : '',
        consent: true,
        signedAt: new Date().toISOString(),
        ip: live ? 'live' : 'sample',
        userAgent: live ? 'live' : 'sample',
        children: [{
          participant: { id: 'guest-' + row.id, name: name, age: Number(data.childAge), minor: true },
          templateCode: 'party_guest',
          initials: data.initials || {},
          checks: data.checks || {},
          locationId: row.locationId,
          brand: row.brand,
          subjectKind: 'party',
          subjectId: row.id,
        }],
      });
      return { record: result.records[0] };
    } catch (err) {
      return { error: err.message || 'Check the waiver to continue.' };
    }
  }

  function validate(data) {
    var bits = String(data.childName || '').trim().split(/\s+/);
    if (bits.length < 2) return 'Add the child’s first and last name.';
    var age = String(data.childAge || '').trim();
    if (!/^\d{1,2}$/.test(age) || Number(age) < 3 || Number(age) > 17) return 'Add the child’s age.';
    if (String(data.parentName || '').trim().length < 2) return 'Parent name is required.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.email || '').trim())) return 'Add an email address.';
    if (!data.waiverAccepted) return 'Accept the electronic-signature consent to continue.';
    var drawn = ui.signMethod !== 'typed';
    if (!drawn && String(data.signerName || '').trim().length < 2) return 'Type the name of the person agreeing to the waiver.';
    var missingInitial = Object.keys(data.initials || {}).some(function (key) { return !/^[A-Za-z]{1,4}$/.test(String(data.initials[key] || '').trim()); });
    var missingCheck = Object.keys(data.checks || {}).some(function (key) { return data.checks[key] !== true; });
    if (missingInitial) return 'Initial each marked section.';
    if (missingCheck) return 'Check each marked section.';
    return '';
  }

  function submitSample(row, data) {
    var problem = validate(data);
    if (problem) return problem;
    var drawn = ui.signMethod !== 'typed';
    var signed = signGuest(row, data, drawn);
    if (signed.error) return signed.error;
    var bits = String(data.childName || '').trim().split(/\s+/);
    var left = parties.spots(row);
    if (left === 0 && row.fullPolicy === 'contact_host') return 'This party is full. Contact the host to ask about a spot.';
    var status = left === 0 ? 'waitlist' : 'rsvp';
    var guest = {
      id: 'local-' + Date.now(),
      partyId: row.id,
      token: 'local-' + Date.now(),
      childFirst: bits.slice(0, -1).join(' '),
      childLast: bits[bits.length - 1],
      age: String(data.childAge || '').trim(),
      parentName: data.parentName.trim(),
      parentEmail: data.email.trim(),
      allergyNote: String(data.allergyNote || '').trim(),
      status: status,
      waiverAccepted: true,
      waiverSigner: drawn ? data.parentName.trim() : data.signerName.trim(),
      waiverVersionId: signed.record.versionId,
      waiverImage: signed.record.signatureImage || '',
      waiverMethod: signed.record.method,
      rsvpedAt: new Date().toISOString(),
    };
    saveExtra(guest);
    ui.done = {
      status: status,
      childLabel: guest.childFirst + ' ' + guest.childLast.charAt(0).toUpperCase() + '.',
      id: guest.id,
      image: guest.waiverImage,
      method: guest.waiverMethod,
    };
    ui.error = '';
    return '';
  }

  function submitLive(row, data) {
    var problem = validate(data);
    if (problem) {
      ui.error = problem;
      render();
      return;
    }
    var drawn = ui.signMethod !== 'typed';
    var signed = signGuest(row, data, drawn);
    if (signed.error) {
      ui.error = signed.error;
      render();
      return;
    }
    ui.busy = true;
    ui.error = '';
    render();
    apiPost('/v1/public/party-booking/rsvp/' + encodeURIComponent(row.slug), {
      parentName: data.parentName,
      email: data.email,
      childName: data.childName,
      childAge: data.childAge,
      allergyNote: data.allergyNote,
      waiverAccepted: true,
      signerName: data.signerName || data.parentName,
    }).then(function (body) {
      ui.busy = false;
      var bits = String(data.childName || '').trim().split(/\s+/);
      ui.done = {
        status: 'rsvp',
        childLabel: bits.slice(0, -1).join(' ') + ' ' + bits[bits.length - 1].charAt(0).toUpperCase() + '.',
        id: body.guestToken,
        token: body.guestToken,
        image: signed.record.signatureImage || '',
        method: signed.record.method,
      };
      return loadLive();
    }).catch(function (err) {
      ui.busy = false;
      ui.error = (err && err.message) || 'The RSVP could not be saved.';
      render();
    });
  }

  function loadLive() {
    if (!live) { render(); return Promise.resolve(); }
    var path = mode === 'party-host'
      ? '/v1/public/party-booking/host/' + encodeURIComponent(qs('token'))
      : '/v1/public/party-booking/rsvp/' + encodeURIComponent((qs('slug') || '').toLowerCase());
    return apiGet(path).then(function (body) {
      liveError = '';
      liveRow = mode === 'party-host' ? liveHost(body.host || {}, qs('token')) : liveGuest(body.party || {});
      render();
    }).catch(function (err) {
      liveRow = null;
      liveError = (err && err.message) || 'The party could not be loaded.';
      render();
    });
  }

  function render() {
    if (live && !liveRow) {
      app.innerHTML = '<article class="event-page"><div class="event-body"><h1>' + (liveError ? 'Party not found' : 'Loading') + '</h1><p>' + (liveError || 'Loading the party…') + '</p></div></article>';
      return;
    }
    var row = overlay(party());
    try { document.body.setAttribute('data-brand', row && row.brand === 'goninja' ? 'goninja' : 'lvlup'); } catch (err) { /* visual only */ }
    if (mode === 'party-host') {
      var qr = '';
      try {
        if (row && window.CrmQr) qr = window.CrmQr.svgUrl(row.publicUrl, row.childFirst + ' ' + row.childLast);
      } catch (err) { qr = ''; }
      document.title = row ? parties.partyCopy(row).title : 'Host list';
      app.innerHTML = '<article class="event-page">' + parties.hostHtml(row, { qr: qr, showTip: params.get('tip') === '1' }) + '</article>';
      return;
    }
    document.title = row ? parties.partyCopy(row).title : 'RSVP';
    app.innerHTML = '<article class="event-page" data-party-slug="' + (row ? row.slug : '') + '">' + parties.guestHtml(row, ui) + '</article>';
    if (window.CrmWaivers) window.CrmWaivers.mount(app);
    var form = app.querySelector('form');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var current = overlay(party());
        if (live) submitLive(current, readForm(form));
        else {
          ui.error = submitSample(current, readForm(form));
          render();
        }
      });
    }
  }

  app.addEventListener('click', function (event) {
    var el = event.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    if (act === 'party-copy') {
      var text = el.getAttribute('data-url') || '';
      var target = el.getAttribute('data-target');
      if (target) {
        var node = document.getElementById(target);
        text = node ? node.value : text;
      }
      var done = function () {
        var note = document.createElement('p');
        note.className = 'quiet';
        note.textContent = 'Copied.';
        el.insertAdjacentElement('afterend', note);
      };
      if (navigator.clipboard && navigator.clipboard.writeText && text) navigator.clipboard.writeText(text).then(done, done);
      else done();
      return;
    }
    if (act === 'party-sign-method' || act === 'party-sign-clear') {
      var form = app.querySelector('form');
      if (form) readForm(form);
      if (act === 'party-sign-clear' && window.CrmWaivers) window.CrmWaivers._padPoints = [];
      if (act === 'party-sign-method') ui.signMethod = el.getAttribute('data-id') === 'typed' ? 'typed' : 'drawn';
      render();
      return;
    }
    if (act === 'party-edit') { ui.done = null; render(); return; }
    if (act === 'party-cancel' && ui.done) {
      if (live && ui.done.token) {
        var slug = (party() || {}).slug || qs('slug');
        apiPost('/v1/public/party-booking/rsvp/' + encodeURIComponent(slug) + '/' + encodeURIComponent(ui.done.token) + '/cancel', {}).then(function () {
          ui.done = null;
          ui.error = '';
          return loadLive();
        }).catch(function (err) {
          ui.error = (err && err.message) || 'The RSVP could not be cancelled.';
          render();
        });
        return;
      }
      saveExtra({ id: ui.done.id, partyId: (party() || {}).id, status: 'cancelled' });
      ui.done = null;
      ui.error = '';
      render();
    }
  });

  if (live) loadLive();
  else render();
})(typeof window !== 'undefined' ? window : this);
