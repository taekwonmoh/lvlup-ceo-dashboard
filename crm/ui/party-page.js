/* Public party RSVP page and the private host page. Sample data only. */
(function () {
  var parties = window.CrmParties;
  var params = new URLSearchParams(location.search);
  var mode = document.body.getAttribute('data-app');
  var app = document.getElementById('app');
  var ui = { error: '', done: null, childName: '', childAge: '', parentName: '', email: '', allergyNote: '', signerName: '', waiverAccepted: false, initials: {}, checks: {} };

  function party() {
    if (mode === 'party-host') return parties.findToken(params.get('token') || '');
    return parties.findSlug((params.get('slug') || 'averysample').toLowerCase());
  }

  function overlay(row) {
    if (!row) return row;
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

  function submit(row, data) {
    var bits = String(data.childName || '').trim().split(/\s+/);
    if (bits.length < 2) return 'Add the child’s first and last name.';
    var age = String(data.childAge || '').trim();
    if (!/^\d{1,2}$/.test(age) || Number(age) < 3 || Number(age) > 17) return 'Add the child’s age.';
    if (String(data.parentName || '').trim().length < 2) return 'Parent name is required.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.email || '').trim())) return 'Add an email address.';
    if (!data.waiverAccepted || String(data.signerName || '').trim().length < 2) return 'Check the waiver and type the name of the person agreeing.';
    var missingInitial = Object.keys(data.initials || {}).some(function (key) { return !/^[A-Za-z]{1,4}$/.test(String(data.initials[key] || '').trim()); });
    var missingCheck = Object.keys(data.checks || {}).some(function (key) { return data.checks[key] !== true; });
    if (missingInitial) return 'Initial each marked section.';
    if (missingCheck) return 'Check each marked section.';
    var left = parties.spots(row);
    if (left === 0 && row.fullPolicy === 'contact_host') return 'This party is full. Contact the host to ask about a spot.';
    var status = left === 0 ? 'waitlist' : 'rsvp';
    var guest = {
      id: 'local-' + Date.now(),
      partyId: row.id,
      token: 'local-' + Date.now(),
      childFirst: bits.slice(0, -1).join(' '),
      childLast: bits[bits.length - 1],
      age: age,
      parentName: data.parentName.trim(),
      parentEmail: data.email.trim(),
      allergyNote: String(data.allergyNote || '').trim(),
      status: status,
      waiverAccepted: true,
      waiverSigner: data.signerName.trim(),
      rsvpedAt: new Date().toISOString(),
    };
    saveExtra(guest);
    ui.done = { status: status, childLabel: guest.childFirst + ' ' + guest.childLast.charAt(0).toUpperCase() + '.', id: guest.id };
    ui.error = '';
    return '';
  }

  function render() {
    var row = overlay(party());
    if (mode === 'party-host') {
      var qr = '';
      try {
        if (row && window.CrmQr) qr = window.CrmQr.svgUrl(row.publicUrl, row.childFirst + ' ' + row.childLast);
      } catch (err) { qr = ''; }
      document.title = row ? parties.partyCopy(row).title : 'Host list';
      app.innerHTML = '<article class="event-page">' + parties.hostHtml(row, { qr: qr }) + '</article>';
      return;
    }
    document.title = row ? parties.partyCopy(row).title : 'RSVP';
    app.innerHTML = '<article class="event-page" data-party-slug="' + (row ? row.slug : '') + '">' + parties.guestHtml(row, ui) + '</article>';
    var form = app.querySelector('form');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var current = overlay(party());
        ui.error = submit(current, readForm(form));
        render();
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
    if (act === 'party-edit') { ui.done = null; render(); return; }
    if (act === 'party-cancel' && ui.done) {
      saveExtra({ id: ui.done.id, partyId: (party() || {}).id, status: 'cancelled' });
      ui.done = null;
      ui.error = '';
      render();
    }
  });

  render();
})();
