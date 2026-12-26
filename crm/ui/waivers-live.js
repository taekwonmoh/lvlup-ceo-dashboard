/**
 * Waivers when the desk is live: who still needs one, signing on the desk tablet, and the
 * owner's switches and wording. A waiver is called signed only after the server stored it.
 * The practice version of these screens stays in waivers.js.
 */
(function (root) {
  'use strict';

  var PAGE = 40;
  var list = { school: null, data: null, failed: false, show: PAGE };
  // Each student's waivers by member id, so the sign page and a profile never undo each other.
  var loaded = {};
  // The profile card on screen. A profile that was just opened asks the server again.
  var cardFor = '';
  var NONE = { id: '', data: null, failed: false, busy: false };
  var at = { from: '', view: '', draft: null, adult: false, busy: false, copy: null, settings: null, text: null, texts: null };
  var host = null;

  function people(n) { return n + (n === 1 ? ' student' : ' students'); }
  function button(act, label, extra, cls) {
    return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + (extra || '') + (at.busy ? ' disabled' : '') + '>' + label + '</button>';
  }
  function longDate(iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); }
  function said(res, fallback) { return res.offline ? 'You are offline. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }

  function loadList(ctx) {
    host = ctx;
    var school = ctx.schoolId && ctx.schoolId !== 'all' ? ctx.schoolId : '';
    list = { school: school, data: null, failed: false, show: PAGE };
    ctx.api('/v1/waivers/missing' + (school ? '?locationId=' + encodeURIComponent(school) : '')).then(function (res) {
      if (list.school !== school) return;
      if (res.ok && res.body && res.body.members) { list.data = res.body; at.settings = Object.assign({}, res.body.settings); } else list.failed = true;
      host.render();
    });
  }

  /** Asks once. A second ask for the same student waits for the first answer. */
  function loadPerson(ctx, id) {
    host = ctx;
    if (!id || (loaded[id] && loaded[id].busy)) return;
    var mine = loaded[id] = { id: id, data: null, failed: false, busy: true };
    ctx.api('/v1/waivers/member/' + encodeURIComponent(id)).then(function (res) {
      mine.busy = false;
      if (loaded[id] !== mine) return;
      if (res.ok && res.body && res.body.member) mine.data = res.body; else mine.failed = true;
      host.render();
    });
  }

  function personFor(ctx, id) {
    if (!loaded[id]) loadPerson(ctx, id);
    return loaded[id] || NONE;
  }

  function staffPage(ctx) {
    var esc = ctx.esc;
    var school = ctx.schoolId && ctx.schoolId !== 'all' ? ctx.schoolId : '';
    if (at.view === 'text') return textHtml(ctx);
    if (list.school !== school) loadList(ctx);
    var head = '<h1>Waivers</h1>';
    if (list.failed) return head + '<p class="quiet">The waiver list could not be loaded.</p>' + button('waiver-live-retry', 'Try again');
    if (!list.data) return head + '<p class="quiet">Loading waivers…</p>';
    var d = list.data;
    var rows = d.members.slice(0, list.show).map(function (row) {
      return '<div class="cc-row cc-done"><span><strong>' + esc(row.firstName + ' ' + row.lastName) + '</strong><span class="meta">' + esc(ctx.schoolName(row.locationId)) + ' · ' +
        (row.older ? 'Signed ' + (row.lastSignedOn ? esc(longDate(row.lastSignedOn)) : 'before') + ', needs the current one' : 'Never signed') + '</span></span>' +
        '<span>' + button('waiver-sign-open', 'Sign', ' data-person="' + esc(row.memberId) + '"', 'textbtn') + '</span></div>';
    }).join('');
    return head + '<p class="lede">' + d.signed + ' of ' + people(d.active) + ' have a current waiver' + (school ? ' at ' + esc(ctx.schoolName(school)) : ', all schools') + '. ' +
      (d.checking ? 'A student without one cannot be booked or checked in.' : 'Waivers are not checked at booking or check-in right now.') + '</p>' +
      '<section class="card"><h2>Needs a signature</h2>' + (rows ? '<div class="cc-list">' + rows + '</div>' : '<p class="quiet">Everyone has signed.</p>') +
      (d.members.length > list.show ? button('waiver-live-more', 'Show more (' + (d.members.length - list.show) + ' left)') : '') + '</section>' +
      (ctx.isAdmin ? settingsHtml() : '');
  }

  function settingsHtml() {
    var s = at.settings;
    return '<section class="card"><h2>Waiver settings</h2>' +
      '<label class="checkline"><input type="checkbox" data-waiver-set="check"' + (s.paused ? '' : ' checked') + '>Stop a booking or check-in when a waiver is missing</label>' +
      '<label class="checkline"><input type="checkbox" data-waiver-set="older"' + (s.acceptOlder ? ' checked' : '') + '>Accept waivers signed in GymDesk or before the current wording</label>' +
      button('waiver-live-settings', at.busy ? 'Saving…' : 'Save', '', 'big primary') + button('waiver-live-texts', 'Edit the waiver wording') + '</section>';
  }

  var SCHOOLS = [
    { id: 'waunakee', name: 'Waunakee' },
    { id: 'eastmad', name: 'East Madison' },
    { id: 'verona', name: 'Verona' },
    { id: 'deforest', name: 'DeForest' },
  ];
  function schoolName(id) {
    var row = SCHOOLS.filter(function (item) { return item.id === id; })[0];
    return row ? row.name : id;
  }
  function schoolRow(template, locationId) {
    return (template.schools || []).filter(function (row) { return row.locationId === locationId; })[0] || null;
  }

  function textHtml(ctx) {
    var esc = ctx.esc;
    if (!at.texts) return '<h1>Waiver wording</h1><p class="quiet">Loading…</p>';
    var t = at.text;
    if (!t) {
      return button('waiver-live-home', 'Back', '', 'textbtn') + '<h1>Waiver wording</h1><p class="lede">LVLUP trial and membership waivers can be different at each school. Go Ninja keeps its own waiver.</p><div class="stack waiver-wording">' + at.texts.map(function (row) {
        var schools = row.perSchool && row.schools ? '<span class="waiver-schools">' + row.schools.map(function (school) {
          return '<button type="button" class="chip' + (school.own ? ' on' : '') + '" data-act="waiver-live-text" data-code="' + esc(row.code) + '" data-school="' + esc(school.locationId) + '">' + esc(schoolName(school.locationId)) + '</button>';
        }).join('') + '</span>' : '';
        return '<div class="card waiver-pick"><button type="button" class="rowbtn" data-act="waiver-live-text" data-code="' + esc(row.code) + '"><span><strong>' + esc(row.title) + '</strong><span class="meta">' + (row.sample ? 'Still the example wording. Replace it before families sign.' : 'Version ' + esc(row.versionNumber)) + (row.perSchool ? ' · each LVLUP school can have its own wording' : '') + '</span></span></button>' + schools + '</div>';
      }).join('') + '</div>';
    }
    var where = t.locationId ? schoolName(t.locationId) : (t.perSchool ? 'Shared wording' : '');
    return button('waiver-live-texts', 'Back', '', 'textbtn') + '<div class="waiver-editor"><h1>' + esc(t.title) + (where ? ' · ' + esc(where) : '') + '</h1>' +
      (t.perSchool ? '<div class="chips waiver-schools">' + SCHOOLS.map(function (school) {
        return '<button type="button" class="chip' + (t.locationId === school.id ? ' on' : '') + '" data-act="waiver-live-text" data-code="' + esc(t.code) + '" data-school="' + esc(school.id) + '">' + esc(school.name) + '</button>';
      }).join('') + '<button type="button" class="chip' + (!t.locationId ? ' on' : '') + '" data-act="waiver-live-text" data-code="' + esc(t.code) + '">Shared</button></div>' : '') +
      '<p class="quiet">Write {participant_name}, {guardian_name}, {school} or {date} where those should appear. People who already signed keep the copy they signed. Saving one school does not change another school.</p>' +
      '<label>Waiver<textarea data-waiver-text="body" rows="16" maxlength="20000">' + esc(t.body) + '</textarea></label>' +
      '<p class="meta waiver-count">' + String(t.body || '').length + ' of 20,000 characters</p>' +
      t.sections.map(function (row) {
        return '<label>' + esc(row.title) + ' (' + (row.mark === 'initials' ? 'initials' : 'checkbox') + ')<textarea data-waiver-text="' + esc(row.id) + '" rows="3" maxlength="20000">' + esc(row.body) + '</textarea></label>';
      }).join('') +
      '<label class="checkline"><input type="checkbox" data-waiver-text="resign"' + (t.requireResign ? ' checked' : '') + '>Everyone at this school needs to sign this new version</label>' +
      button('waiver-live-publish', at.busy ? 'Saving…' : 'Use this wording', '', 'big primary') + '</div>';
  }

  function profileCard(ctx, id) {
    var esc = ctx.esc;
    if (cardFor !== id) { cardFor = id; loadPerson(ctx, id); }
    var person = personFor(ctx, id);
    var open = '<h2>Waiver</h2><div class="card">';
    if (person.failed) return open + '<p class="quiet">Waivers could not be loaded.</p>' + button('waiver-live-person', 'Try again', ' data-person="' + esc(id) + '"') + '</div>';
    var d = person.data;
    if (!d) return open + '<p class="quiet">Loading…</p></div>';
    var older = d.status === 'needs_resign';
    var line = d.needs.length
      ? '<p><span class="badge bad">' + (older ? 'Needs the current waiver' : 'Waiver missing') + '</span></p>' + (d.blocked ? '<p class="meta">This student cannot be booked or checked in until it is signed.</p>' : '') +
        button('waiver-sign-open', 'Sign now', ' data-person="' + esc(id) + '"', 'big primary')
      : d.status === 'covered' ? '<p><span class="badge ok">Waiver signed</span></p>' : '<p class="quiet">No waiver is needed for this program.</p>';
    return open + line + d.signed.map(function (row) {
      return '<p class="meta">' + esc(row.title) + (row.signedOn ? ' · signed ' + esc(longDate(row.signedOn)) : '') +
        (row.recordId ? ' ' + button('waiver-record', 'See the signed copy', ' data-id="' + esc(row.recordId) + '"', 'textbtn') : ' · on paper or in GymDesk') + '</p>';
    }).join('') + '</div>';
  }

  function plan(d) {
    var lib = root.CrmWaivers;
    var m = d.member;
    var student = { id: m.id, first: m.firstName, last: m.lastName, birthDate: m.birthDate || '', today: d.today, school: m.locationId, minor: !at.adult };
    var minor = lib.isMinor(student);
    var draft = at.draft || {};
    var context = lib.contextForPerson(student);
    context.date = d.today;
    context.guardianName = minor ? (draft.guardianName || d.guardians[0] || '') : m.firstName + ' ' + m.lastName;
    return {
      children: [{
        person: student, include: true, context: context,
        templates: d.needs.map(function (t) { return { code: t.code, title: t.title, versions: [{ id: t.versionId, number: t.versionNumber, body: t.body, sections: t.sections }] }; }),
      }],
      guardianNeeded: minor, guardianName: context.guardianName, relationship: draft.relationship || 'Parent', typedName: draft.signature || '',
      consent: draft.consent, draft: at.draft, busy: at.busy, desk: true,
      note: 'Type the name exactly as it is written above, then draw the signature. The school keeps the signed copy.',
    };
  }

  function screen(ctx) {
    var esc = ctx.esc;
    if (ctx.ui.waiverScreen === 'record') {
      var c = at.copy;
      if (!c) return button('waiver-back', 'Back', '', 'textbtn') + '<p class="quiet">Loading the signed copy…</p>';
      var mark = c.signature_method === 'initials' || String(c.drawn_signature || '').indexOf('initials:') === 0
        ? 'Initials ' + esc(c.signer_initials || String(c.drawn_signature || '').replace('initials:', ''))
        : 'Drawn signature';
      return button('waiver-back', 'Back', '', 'textbtn') + '<h1>Signed waiver</h1><p class="meta">' + esc(c.participant_name) + ' · signed by ' + esc(c.typed_name) + (c.relationship ? ' (' + esc(c.relationship) + ')' : '') + ' · ' + mark + '</p>' +
        '<div class="card waiver-copy">' + root.CrmWaivers.renderMarkup(c.signed_text, { participant_name: '', guardian_name: '', date: '', school: '', brand: '' }) + '</div>';
    }
    var id = ctx.ui.waiverPerson;
    var person = personFor(ctx, id);
    if (!person.data) return button('waiver-back', 'Back', '', 'textbtn') + '<p class="quiet">' + (person.failed ? 'This waiver could not be loaded. Go back and try again.' : 'Loading the waiver…') + '</p>';
    if (!person.data.needs.length) return button('waiver-back', 'Back', '', 'textbtn') + '<h1>Waiver signed</h1>';
    if (person.data.needs.some(function (t) { return t.sample; })) {
      return button('waiver-back', 'Back', '', 'textbtn') + '<h1>Waiver not ready</h1><p>This is still the example wording, so nobody can sign it yet.</p>' +
        (ctx.isAdmin ? button('waiver-live-texts', 'Add the school’s waiver', '', 'big primary') : '<p>Ask the owner to add the school’s waiver first.</p>');
    }
    return (person.data.member.birthDate ? '' : '<label class="checkline"><input type="checkbox" data-act="waiver-live-adult"' + (at.adult ? ' checked' : '') + '>This student is 18 or older and signs for themselves</label>') +
      root.CrmWaivers.signingHtml(plan(person.data));
  }

  function byTemplate(values, id) {
    var out = {};
    Object.keys(values).forEach(function (key) {
      var bits = key.split(':');
      if (bits[0] === id) (out[bits[1]] = out[bits[1]] || {})[bits[2]] = values[key];
    });
    return out;
  }

  function sign(ctx) {
    var id = ctx.ui.waiverPerson;
    var d = personFor(ctx, id).data;
    if (!d) return;
    var form = root.CrmWaivers.readSignForm(document);
    var versions = {};
    d.needs.forEach(function (t) { versions[t.code] = t.versionId; });
    at.draft = form;
    at.busy = true;
    ctx.render();
    ctx.api('/v1/waivers/member/' + encodeURIComponent(id) + '/sign', {
      method: 'POST',
      body: {
        versions: versions, guardianName: form.guardianName, relationship: form.relationship, typedName: form.signature, consent: form.consent, points: form.points,
        initials: byTemplate(form.initials, id), checks: byTemplate(form.checks, id), adult: at.adult, userAgent: navigator.userAgent,
      },
    }).then(function (res) {
      at.busy = false;
      if (!(res.ok && res.body && res.body.persisted === true)) {
        ctx.toast('bad', said(res, 'The waiver was not saved. Try again.'));
        if (res.status === 409) loadPerson(ctx, id);
        ctx.render();
        return;
      }
      if (ctx.ui.waiverPerson === id) goBack(ctx);
      list.school = null;
      delete loaded[id];
      ctx.toast('ok', 'Waiver signed and saved.');
      ctx.render();
    });
  }

  /** The page is drawn behind an open profile, so the profile steps aside until Back. */
  function overProfile(ctx, screenName) {
    var from = ctx.ui.waiverScreen ? at.from : ctx.ui.drawer || '';
    close(ctx);
    at.from = from;
    ctx.ui.drawer = '';
    ctx.ui.waiverScreen = screenName;
  }

  function goBack(ctx) {
    close(ctx);
    if (at.from && !ctx.ui.drawer) ctx.ui.drawer = at.from;
    at.from = '';
  }

  function close(ctx) {
    root.CrmWaivers._padPoints = [];
    ctx.ui.waiverScreen = '';
    at.draft = null;
    at.adult = false;
    at.copy = null;
  }

  function saveSettings(ctx) {
    at.settings = {
      paused: !document.querySelector('[data-waiver-set="check"]').checked,
      acceptOlder: document.querySelector('[data-waiver-set="older"]').checked,
    };
    at.busy = true;
    ctx.render();
    ctx.api('/v1/waivers/settings', { method: 'PUT', body: at.settings }).then(function (res) {
      at.busy = false;
      if (!res.ok) { ctx.toast('bad', said(res, 'The settings were not saved. Try again.')); ctx.render(); return; }
      ctx.toast('ok', 'Waiver settings saved.');
      loadList(ctx);
      ctx.render();
    });
  }

  function publish(ctx) {
    var t = at.text;
    var sections = {};
    document.querySelectorAll('[data-waiver-text]').forEach(function (el) {
      var key = el.getAttribute('data-waiver-text');
      if (key === 'resign') t.requireResign = el.checked;
      else if (key === 'body') t.body = el.value;
      else sections[key] = el.value;
    });
    t.sections = t.sections.map(function (row) { return Object.assign({}, row, { body: sections[row.id] }); });
    at.busy = true;
    ctx.render();
    ctx.api('/v1/waivers/text/' + encodeURIComponent(t.code), { method: 'PUT', body: { versionId: t.versionId, body: t.body, sections: sections, requireResign: t.requireResign === true, locationId: t.locationId || '' } }).then(function (res) {
      at.busy = false;
      if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'The wording was not saved. Try again.')); ctx.render(); return; }
      at.texts = at.texts.map(function (row) { return row.code === t.code ? res.body.template : row; });
      at.text = null;
      list.school = null;
      loaded = {};
      ctx.toast('ok', 'Saved. New signatures use this wording.');
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('waiver-') !== 0) return false;
    host = ctx;
    if (at.busy) return true;
    if (act === 'waiver-sign-open') {
      overProfile(ctx, 'sign');
      ctx.ui.waiverPerson = el.getAttribute('data-person') || '';
      loadPerson(ctx, ctx.ui.waiverPerson);
      ctx.render();
    } else if (act === 'waiver-back') { goBack(ctx); ctx.render(); }
    else if (act === 'waiver-clear') { at.draft = root.CrmWaivers.readSignForm(document); root.CrmWaivers._padPoints = []; ctx.render(); }
    else if (act === 'waiver-submit') sign(ctx);
    else if (act === 'waiver-live-adult') { at.draft = root.CrmWaivers.readSignForm(document); at.adult = !at.adult; ctx.render(); }
    else if (act === 'waiver-record') {
      overProfile(ctx, 'record');
      ctx.api('/v1/waivers/signed/' + encodeURIComponent(el.getAttribute('data-id'))).then(function (res) {
        if (res.ok && res.body && res.body.signature) at.copy = res.body.signature;
        else { goBack(ctx); ctx.toast('bad', said(res, 'The signed copy could not be opened.')); }
        ctx.render();
      });
      ctx.render();
    } else if (act === 'waiver-live-person') { loadPerson(ctx, el.getAttribute('data-person')); ctx.render(); }
    else if (act === 'waiver-live-retry') { loadList(ctx); ctx.render(); }
    else if (act === 'waiver-live-more') { list.show += PAGE; ctx.render(); }
    else if (act === 'waiver-live-settings') saveSettings(ctx);
    else if (act === 'waiver-live-home') { at.view = ''; ctx.render(); }
    else if (act === 'waiver-live-text') {
      var picked = at.texts.filter(function (row) { return row.code === el.getAttribute('data-code'); })[0];
      var school = el.getAttribute('data-school') || '';
      var own = school && picked ? schoolRow(picked, school) : null;
      at.text = Object.assign({ requireResign: false, locationId: school }, picked, own ? { versionId: own.versionId, versionNumber: own.versionNumber, body: own.body, sections: own.sections, sample: own.sample } : {});
      ctx.render();
    }
    else if (act === 'waiver-live-publish') publish(ctx);
    else if (act === 'waiver-live-texts') {
      close(ctx);
      ctx.ui.tab = 'waivers';
      ctx.ui.drawer = '';
      at.view = 'text';
      at.text = null;
      ctx.render();
      ctx.api('/v1/waivers/text').then(function (res) {
        if (res.ok && res.body && res.body.templates) at.texts = res.body.templates;
        else { at.view = ''; ctx.toast('bad', said(res, 'The wording could not be loaded.')); }
        ctx.render();
      });
    }
    return true;
  }

  root.CrmWaiversLive = { staffPage: staffPage, profileCard: profileCard, screen: screen, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : this);
