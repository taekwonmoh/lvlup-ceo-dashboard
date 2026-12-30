/* Student details at the top of a live profile: the facts GymDesk showed, the ATA number,
 * and each person's phone and email. Extra contacts, such as a parent in another home, are
 * added here. Saving a contact sends nothing. */
(function (root) {
  var FIELDS = ['first', 'last', 'rel', 'phone', 'email', 'for'];
  var CHECKS = ['texts', 'emails'];
  var STATUS = { active: 'Active', hold: 'On hold', cancelled: 'Cancelled', canceled: 'Cancelled', prospect: 'Prospect' };

  function phone(value) {
    var digits = String(value || '').replace(/\D/g, '');
    if (digits.length === 11 && digits.charAt(0) === '1') digits = digits.slice(1);
    return digits.length === 10 ? '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6) : String(value || '');
  }

  function address(value) { return String(value || '').indexOf('@') > 0 ? String(value) : phone(value); }

  function day(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    if (!m) return '';
    return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] + ' ' + Number(m[3]) + ', ' + m[1];
  }

  function title(value) { return value ? value.charAt(0).toUpperCase() + value.slice(1) : ''; }

  function state(ui, id) {
    if (!ui.memberInfo || ui.memberInfo.id !== id) ui.memberInfo = { id: id, ata: false, ataValue: '', form: null, removing: '', busy: false, error: '' };
    return ui.memberInfo;
  }

  /** Belts and classes. The Go Ninja side has neither. */
  var BELTS = ['Rank', 'Last promoted', 'Last class', 'Classes', 'Belt size'];

  function factsHtml(esc, pack, st) {
    var p = pack.profile;
    var ninja = !!root.CrmSide && root.CrmSide.now() === 'goninja';
    var up = pack.upcoming || {};
    var dollars = up.amountCents ? '$' + (up.amountCents / 100).toFixed(2) : '';
    var rows = [
      ['Age', p.age == null ? '' : String(p.age)],
      ['Birthday', day(p.birthDate)],
      ['Rank', p.rank],
      ['Last promoted', day(p.lastPromotedOn)],
      ['Program', p.program],
      ['Membership', up.planName],
      ['Next payment', [day(up.nextBillOn), dollars].filter(Boolean).join(' · ')],
      ['Status', STATUS[p.status] || title(p.status)],
      ['Member since', day(p.memberSince)],
      ['Last class', day(p.lastClassOn)],
      ['Classes', p.totalClasses ? p.totalClasses + ' total, ' + p.classesLast30 + ' in the last 30 days' : ''],
      ['Belt size', p.beltSize],
      ['Address', p.address],
      ['GymDesk ID', p.gymdeskMemberId],
    ].filter(function (row) { return (pack.canSeeMoney !== false || row[0] !== 'Next payment') && !(ninja && BELTS.indexOf(row[0]) >= 0); });
    // Shown only when there is something to show. The rows above always appear, so gaps are easy to spot.
    var extra = [
      ['Goes by', p.preferredName], ['Gender', title(p.gender)], ['Uniform size', p.uniformSize], ['Student email', p.email],
      ['Medical notes', p.medicalNotes], ['Restrictions', p.restrictions], ['Hold', [p.holdReason, p.holdResumeOn ? 'back ' + day(p.holdResumeOn) : ''].filter(Boolean).join(', ')],
      ['Cancelled', [day(p.canceledOn), p.cancelReason].filter(Boolean).join(', ')],
    ].filter(function (row) { return row[1]; });
    var ata = st.ata
      ? '<span class="info-ata"><input id="ata-number" data-info="ata" maxlength="32" autocomplete="off" aria-label="ATA number" value="' + esc(st.ataValue) + '">' +
        '<button type="button" class="big primary" data-act="info-ata-save"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button>' +
        '<button type="button" class="textbtn" data-act="info-ata-cancel">Cancel</button></span>' + (st.error ? '<span class="info-error" role="alert">' + esc(st.error) + '</span>' : '')
      : esc(p.ataMembershipNumber || 'Not on file') + ' <button type="button" class="textbtn" data-act="info-ata-edit">' + (p.ataMembershipNumber ? 'Edit' : 'Add') + '</button>';
    function line(label, html, quiet) { return '<div><dt>' + esc(label) + '</dt><dd' + (quiet ? ' class="quiet"' : '') + '>' + html + '</dd></div>'; }
    return '<h2>Student info</h2><dl class="info-grid">' + (ninja ? '' : line('ATA #', ata)) + rows.concat(extra).map(function (row) {
      return line(row[0], esc(row[1] || 'Not on file'), !row[1]);
    }).join('') + '</dl>';
  }

  function reachHtml(esc, value, name, note) {
    var isEmail = value.indexOf('@') > 0;
    return '<div class="info-reach"><span><strong>' + esc(address(value)) + '</strong>' + (note ? '<span class="meta">' + esc(note) + '</span>' : '') + '</span><span class="info-reach-acts">' +
      '<button type="button" class="chip" data-act="info-message" data-to="' + esc(value) + '" data-name="' + esc(name) + '">' + (isEmail ? 'Email' : 'Text') + '</button>' +
      '<button type="button" class="chip" data-act="info-copy" data-to="' + esc(value) + '">Copy</button></span></div>';
  }

  function formHtml(esc, st, kids, canSignIn) {
    var f = st.form;
    function field(key, label, attrs) {
      return '<label>' + label + '<input id="ci-' + key + '" data-info="' + key + '" value="' + esc(f[key]) + '" ' + attrs + '></label>';
    }
    function check(key, label) {
      return '<label class="info-check"><input type="checkbox" id="ci-' + key + '" data-info="' + key + '"' + (f[key] ? ' checked' : '') + '> ' + label + '</label>';
    }
    return '<div class="card info-form"><h3>' + (f.id ? 'Edit contact' : 'Add a contact') + '</h3><div class="info-two">' +
      field('first', 'First name', 'maxlength="80" autocomplete="off"') + field('last', 'Last name', 'maxlength="80" autocomplete="off"') + '</div>' +
      field('rel', 'Relationship', 'maxlength="80" placeholder="Dad, Grandma" autocomplete="off"') +
      '<div class="info-two">' + field('phone', 'Phone', 'inputmode="numeric" maxlength="20" autocomplete="off"') + field('email', 'Email', 'inputmode="email" maxlength="200" autocomplete="off"') + '</div>' +
      '<label>For<select id="ci-for" data-info="for"><option value="">The whole family</option>' + kids.map(function (kid) {
        return '<option value="' + esc(kid.id) + '"' + (f['for'] === kid.id ? ' selected' : '') + '>' + esc(kid.firstName + ' ' + kid.lastName) + ' only</option>';
      }).join('') + '</select></label>' +
      check('texts', 'Send this person the texts we write to the family') + check('emails', 'Send this person the emails we write to the family') +
      '<p class="meta">Billing messages still go only to the paying parent. This does not create a login.' + (canSignIn ? ' You can give them one after you save.' : '') + '</p>' +
      (st.error ? '<p class="info-error" role="alert">' + esc(st.error) + '</p>' : '') +
      '<div class="info-form-acts"><button type="button" class="big primary" data-act="info-contact-save"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save contact') + '</button>' +
      '<button type="button" class="big" data-act="info-contact-cancel">Cancel</button></div></div>';
  }

  /** What an added person may do. Drawn only while the server sends it, so with the switch off nothing here is new. */
  function accessHtml(esc, pack, c, st) {
    if (!pack.familyAccounts || !pack.familyAccounts.logins) return '';
    var a = c.access || { signIn: false, newsletters: false, manage: false, state: 'off', newslettersState: 'off' };
    var lead = pack.familyAccounts.canChange;
    if (c.kind && c.kind !== 'other') return '';
    if (!c.email) return '<p class="meta">Add an email to give this person a sign-in or newsletters.</p>';
    function row(key, label, words, locked) {
      return '<div class="info-reach info-access"><span><strong>' + label + '</strong><span class="meta">' + esc(words) + '</span></span>' + (locked ? '' : '<span class="info-reach-acts"><button type="button" class="chip' + (a[key] ? ' on' : '') + '" data-act="info-access" data-id="' + esc(c.id) + '" data-key="' + key + '" aria-pressed="' + (a[key] ? 'true' : 'false') + '"' + (st.busy ? ' disabled' : '') + '>' + (a[key] ? 'Turn off' : 'Turn on') + '</button></span>') + '</div>';
    }
    var signIn = !a.signIn ? 'Off. Turned on, they see every student, book classes, and can pay with the saved cards. They cannot add, change, or remove a card.'
      : a.needsStaff ? 'Not yet. Somebody else already uses this email. See Family requests.' : a.state === 'on' ? 'On. They have signed in.' : 'On. Waiting for their first sign-in.';
    var news = a.saidNo ? 'They said no. Only they can turn this on.' : { off: 'Off.', waiting: 'Waiting for their yes. We email them a link.', on: 'On.', stopped: 'Stopped. They unsubscribed.' }[a.newslettersState] || 'Off.';
    return row('signIn', 'Can sign in to this family account', signIn, !lead) + row('newsletters', 'Gets newsletters and school emails', news, false) +
      (a.signIn && !a.needsStaff ? row('manage', 'Can add and remove other people', a.manage ? 'On.' : 'Off.', !lead) : '');
  }

  function peopleHtml(esc, pack, st, ui) {
    var kids = (pack.family && pack.family.members) || [];
    var logins = !!(pack.familyAccounts && pack.familyAccounts.logins && pack.familyAccounts.canChange);
    var parents = ((pack.family && pack.family.guardians) || []).map(function (g) {
      var name = (g.firstName + ' ' + g.lastName).trim() || 'Parent';
      var phones = g.phones || [];
      var emails = g.emails || [];
      function gets(value) { return (g.gets || []).indexOf(value) >= 0; }
      var editor = root.CrmMemberEdit;
      var form = editor && g.id ? editor.parentFormHtml(esc, ui, pack.memberId, g.id) : '';
      if (form) return form;
      return '<div class="card info-person"><div class="info-person-head"><strong>' + esc(name) + '</strong><span class="meta">' + esc([g.relationship || 'Parent', g.role === 'payer' ? 'pays the bill' : ''].filter(Boolean).join(' · ')) + '</span></div>' +
        phones.map(function (value) { return reachHtml(esc, value, name, gets(value) ? 'Gets our texts' : 'Not on our texts'); }).join('') +
        emails.map(function (value) { return reachHtml(esc, value, name, gets(value) ? 'Gets our emails' : 'Not on our emails'); }).join('') +
        (phones.length ? '' : '<p class="quiet">No phone on file.</p>') + (emails.length ? '' : '<p class="quiet">No email on file.</p>') +
        (g.id ? (g.tuitionReceipts || []) : []).map(function (row) {
          return '<div class="info-reach"><span><strong>Tuition receipts by email</strong><span class="meta">' + (row.on ? 'On. ' : 'Off. ') + esc(row.email) + '</span></span><span class="info-reach-acts">' +
            '<button type="button" class="chip' + (row.on ? ' on' : '') + '" data-act="info-receipts" data-id="' + esc(g.id) + '" data-email="' + esc(row.email) + '" aria-pressed="' + (row.on ? 'true' : 'false') + '"' + (st.busy ? ' disabled' : '') + '>' + (row.on ? 'Turn off' : 'Turn on') + '</button></span></div>';
        }).join('') +
        (g.id && (g.tuitionReceipts || []).length ? '<p class="meta">Change this only when the family asks. One-time receipts and declined payment emails always go out.</p>' : '') +
        (editor && g.id ? '<div class="info-row-acts"><button type="button" class="textbtn" data-act="me-parent" data-id="' + esc(g.id) + '">Edit</button></div>' : '') + '</div>';
    }).join('');
    var contacts = (pack.contacts || []).map(function (c) {
      if (st.form && st.form.id === c.id) return formHtml(esc, st, kids, logins);
      var name = (c.firstName + ' ' + c.lastName).trim();
      var kid = c.memberId ? kids.filter(function (row) { return row.id === c.memberId; })[0] : null;
      var about = [c.relationship || title(c.kind === 'other' ? 'contact' : c.kind + ' contact'), kid ? 'for ' + kid.firstName + ' only' : '', c.addedBy === 'family' ? 'added by the family' : ''].filter(Boolean).join(' · ');
      return '<div class="card info-person"><div class="info-person-head"><strong>' + esc(name) + '</strong><span class="meta">' + esc(about) + '</span></div>' +
        (c.phone ? reachHtml(esc, c.phone, name, c.getsTexts ? 'Gets our texts' : 'Not on our texts') : '') +
        (c.email ? reachHtml(esc, c.email, name, c.getsEmails ? 'Gets our emails' : 'Not on our emails') : '') + accessHtml(esc, pack, c, st) +
        (st.removing === c.id
          ? '<div class="info-remove"><span>Remove ' + esc(name) + '?</span><button type="button" class="textbtn bad" data-act="info-contact-remove-yes" data-id="' + esc(c.id) + '">Remove</button><button type="button" class="textbtn" data-act="info-contact-remove-no">Keep</button></div>'
          : '<div class="info-row-acts"><button type="button" class="textbtn" data-act="info-contact-edit" data-id="' + esc(c.id) + '">Edit</button><button type="button" class="textbtn" data-act="info-contact-remove" data-id="' + esc(c.id) + '">Remove</button></div>') + '</div>';
    }).join('');
    return '<h2 id="part-family">Parents and contacts</h2>' + (parents || '<p class="quiet">No parent on file.</p>') + contacts +
      (st.form && !st.form.id ? formHtml(esc, st, kids, logins) : '<button type="button" class="big" data-act="info-contact-new">Add another phone or email</button>') +
      (root.CrmFamilyRequests ? root.CrmFamilyRequests.joinHtml(esc, pack) : '');
  }

  /** What the family changed itself in the members app, newest first. Drawn only when the server sends some. */
  function changesHtml(esc, pack) {
    var rows = pack.familyChanges || [];
    if (!rows.length) return '';
    // A phone number is kept as +1 and ten digits, also inside "Name, Aunt, +1..., for every student".
    function value(text) { return text ? esc(text).replace(/\+1(\d{3})(\d{3})(\d{4})(?!\d)/g, '($1) $2-$3') : '<span class="quiet">empty</span>'; }
    return '<h2 id="part-family-changes">Changed by the family</h2><p class="meta">Changes a parent made in the members app. Nothing here was changed by staff.</p>' +
      '<ul class="info-changes">' + rows.map(function (row) {
        return '<li class="card info-change' + (row.notice ? ' notice' : '') + '"><div class="info-person-head"><strong>' + esc(row.label + (row.about ? ' · ' + row.about : '')) + '</strong>' +
          '<span class="meta">' + esc([day(row.on), row.by].filter(Boolean).join(' · ')) + '</span></div>' +
          '<dl class="info-change-values"><div><dt>Was</dt><dd>' + value(row.from) + '</dd></div><div><dt>Now</dt><dd>' + value(row.to) + '</dd></div></dl></li>';
      }).join('') + '</ul>';
  }

  /** Empty until the API sends profile details, so an older API keeps the older layout. */
  function html(esc, who, pack, ui) {
    if (!who || !who.live) return '';
    if (!pack) return '<h2>Student info</h2><p class="quiet">Loading student info.</p>';
    if (!pack.profile) return '';
    var st = state(ui, who.id);
    return '<section class="member-info">' + factsHtml(esc, pack, st) + peopleHtml(esc, pack, st, ui) + changesHtml(esc, pack) + '</section>';
  }

  /** Keeps typed text when the profile redraws. */
  function onInput(target, ui) {
    var key = target && target.getAttribute ? target.getAttribute('data-info') : '';
    var st = ui.memberInfo;
    if (!key || !st) return false;
    if (key === 'ata') st.ataValue = target.value;
    else if (st.form) st.form[key] = target.type === 'checkbox' ? target.checked : target.value;
    return true;
  }

  function readForm(st) {
    FIELDS.concat(CHECKS).forEach(function (key) {
      var node = root.document.getElementById('ci-' + key);
      if (node) st.form[key] = CHECKS.indexOf(key) >= 0 ? !!node.checked : node.value;
    });
    var f = st.form;
    return {
      firstName: f.first, lastName: f.last, relationship: f.rel, phone: f.phone, email: f.email,
      memberId: f['for'] || null, getsTexts: f.texts, getsEmails: f.emails,
    };
  }

  /** ctx: { ui, api, render, toast, pack, message }. Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('info-') !== 0) return false;
    var ui = ctx.ui;
    var id = ui.drawer;
    var pack = ctx.pack(id);
    if (!id || !pack || !pack.profile) return true;
    var st = state(ui, id);
    var base = '/v1/desk/members/' + encodeURIComponent(id) + '/contacts';
    var contactId = el.getAttribute('data-id') || '';

    function draw() { ui.holdScroll = true; ctx.render(); }
    function save(path, options, done) {
      if (st.busy) return;
      st.busy = true; st.error = '';
      draw();
      ctx.api(path, options).then(function (res) {
        st.busy = false;
        if (!res.ok) {
          var error = res.body && res.body.error;
          st.error = res.offline ? 'The CRM did not answer. Nothing was saved.' : ((error && error.message) || 'That did not save.');
          if (options.method === 'DELETE' || act === 'info-receipts' || act === 'info-access') { st.removing = ''; ui.holdScroll = true; ctx.toast('bad', st.error); st.error = ''; return; }
          draw();
          return;
        }
        done(res.body || {});
      });
    }

    if (act === 'info-ata-edit') { st.ata = true; st.ataValue = pack.profile.ataMembershipNumber || ''; st.error = ''; st.form = null; draw(); return true; }
    if (act === 'info-ata-cancel') { st.ata = false; st.error = ''; draw(); return true; }
    if (act === 'info-ata-save') {
      var box = root.document.getElementById('ata-number');
      if (box) st.ataValue = box.value;
      save('/v1/members/' + encodeURIComponent(id) + '/ata', { method: 'PUT', body: { ataMembershipNumber: String(st.ataValue).trim() } }, function (body) {
        pack.profile.ataMembershipNumber = body.ataMembershipNumber || '';
        st.ata = false;
        ui.holdScroll = true;
        ctx.toast('ok', 'ATA number saved.');
      });
      return true;
    }
    if (act === 'info-receipts') {
      var parent = ((pack.family && pack.family.guardians) || []).filter(function (g) { return g.id === contactId; })[0];
      var choice = ((parent && parent.tuitionReceipts) || []).filter(function (row) { return row.email === el.getAttribute('data-email'); })[0];
      if (!choice) return true;
      save('/v1/desk/members/' + encodeURIComponent(id) + '/guardians/' + encodeURIComponent(contactId) + '/receipts', { method: 'PUT', body: { email: choice.email, on: !choice.on } }, function (body) {
        choice.on = body.on === true;
        ui.holdScroll = true;
        ctx.toast('ok', 'Tuition receipts are ' + (choice.on ? 'on' : 'off') + ' for ' + choice.email + '.');
      });
      return true;
    }
    if (act === 'info-access') {
      var person = (pack.contacts || []).filter(function (c) { return c.id === contactId; })[0];
      var key = el.getAttribute('data-key');
      if (!person || ['signIn', 'newsletters', 'manage'].indexOf(key) < 0) return true;
      var change = {};
      change[key] = !(person.access && person.access[key]);
      save(base + '/' + encodeURIComponent(contactId) + '/access', { method: 'PUT', body: change }, function (body) {
        person.access = body.contact.access;
        ui.holdScroll = true;
        ctx.toast('ok', person.access && person.access.needsStaff ? 'Saved, but somebody else already uses that email. Check it on the Family requests page.' : 'Saved. The paying parent gets an email about it.');
      });
      return true;
    }
    if (act === 'info-contact-new') {
      st.form = { id: '', first: '', last: '', rel: '', phone: '', email: '', 'for': '', texts: true, emails: true };
      st.ata = false; st.error = ''; st.removing = ''; draw(); return true;
    }
    if (act === 'info-contact-edit') {
      var row = (pack.contacts || []).filter(function (c) { return c.id === contactId; })[0];
      if (!row) return true;
      st.form = { id: row.id, first: row.firstName, last: row.lastName, rel: row.relationship, phone: phone(row.phone), email: row.email, 'for': row.memberId || '', texts: row.getsTexts, emails: row.getsEmails };
      st.ata = false; st.error = ''; st.removing = ''; draw(); return true;
    }
    if (act === 'info-contact-cancel') { st.form = null; st.error = ''; draw(); return true; }
    if (act === 'info-contact-save') {
      if (!st.form) return true;
      var editing = st.form.id;
      save(editing ? base + '/' + encodeURIComponent(editing) : base, { method: editing ? 'PATCH' : 'POST', body: readForm(st) }, function (body) {
        var list = pack.contacts || [];
        // A contact for one brother or sister does not belong on this student's profile.
        var here = !body.contact.memberId || body.contact.memberId === id;
        pack.contacts = editing ? list.map(function (c) { return c.id === editing ? body.contact : c; }) : list.concat([body.contact]);
        if (!here) pack.contacts = pack.contacts.filter(function (c) { return c.id !== body.contact.id; });
        st.form = null;
        ui.holdScroll = true;
        ctx.toast('ok', 'Contact saved. Nothing was sent.');
      });
      return true;
    }
    if (act === 'info-contact-remove') { st.removing = contactId; st.form = null; draw(); return true; }
    if (act === 'info-contact-remove-no') { st.removing = ''; draw(); return true; }
    if (act === 'info-contact-remove-yes') {
      save(base + '/' + encodeURIComponent(contactId), { method: 'DELETE' }, function () {
        pack.contacts = (pack.contacts || []).filter(function (c) { return c.id !== contactId; });
        st.removing = '';
        ui.holdScroll = true;
        ctx.toast('ok', 'Contact removed.');
      });
      return true;
    }
    if (act === 'info-message') {
      ctx.message(id, { address: el.getAttribute('data-to'), name: el.getAttribute('data-name') });
      return true;
    }
    if (act === 'info-copy') {
      var value = address(el.getAttribute('data-to'));
      var clip = root.navigator && root.navigator.clipboard;
      if (!clip) { ctx.toast('bad', 'Copy is not available here. Select the text instead.'); return true; }
      clip.writeText(value).then(function () { ui.holdScroll = true; ctx.toast('ok', 'Copied ' + value + '.'); },
        function () { ctx.toast('bad', 'Copy did not work. Select the text instead.'); });
      return true;
    }
    return true;
  }

  root.CrmMemberInfo = { html: html, handle: handle, onInput: onInput, address: address };
})(typeof window !== 'undefined' ? window : globalThis);
