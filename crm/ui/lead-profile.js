/*
 * One lead, opened. A lead card, a search result and "Open lead" on a class list all come here.
 * It reads GET /v1/leads/:id. The two saves (PATCH /v1/leads/:id and POST /v1/leads/:id/notes) are
 * offered only when the server says this login may, so with the switch off nothing can be pressed.
 * Acts start with lp-. Close is the Close of every profile, so Back closes it the same way.
 * See ui/HOOKS.md.
 */
(function (root) {
  'use strict';

  var st = fresh();
  function fresh() { return { id: '', hint: null, data: null, loading: false, error: '', edit: null, saving: false, said: '', note: '', noteSaving: false, noteSaid: '', closing: false, more: false }; }

  function path(ctx, id, tail) {
    var q = (ctx.query || []).join('&');
    return '/v1/leads/' + encodeURIComponent(id) + (tail || '') + (q ? '?' + q : '');
  }

  function load(ctx) {
    var id = st.id;
    st.loading = true;
    st.error = '';
    ctx.api(path(ctx, id)).then(function (res) {
      if (st.id !== id) return;
      st.loading = false;
      if (res && res.ok && res.body && res.body.lead) { st.data = res.body; if (ctx.loaded) ctx.loaded(res.body.lead); }
      else st.error = res && res.status === 404 ? 'This lead could not be opened with your login.' : 'The lead did not load. Check the connection and try again.';
      ctx.render();
    }, function () {
      if (st.id !== id) return;
      st.loading = false;
      st.error = 'The lead did not load. Check the connection and try again.';
      ctx.render();
    });
  }

  /** hint: { name, parent, locationId } from the row that was tapped, shown until the lead is in. */
  function open(ctx, id, hint) {
    if (!id) return;
    if (st.id === id && (st.data || st.loading)) return;
    st = fresh();
    st.id = id;
    st.hint = hint || null;
    load(ctx);
  }
  function close() { st = fresh(); }
  function openId() { return st.id; }
  /** Something typed that Close would lose. */
  function typed() { return !!st.edit || String(st.note || '').trim() !== ''; }

  function prettyDay(day) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
    if (!m) return '';
    var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return names[Number(m[2]) - 1] + ' ' + Number(m[3]) + ', ' + m[1];
  }
  function prettyPhone(value) {
    var d = String(value || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
    return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(value || '');
  }

  function row(esc, label, value) {
    return '<div class="lp-row"><dt>' + esc(label) + '</dt><dd>' + value + '</dd></div>';
  }
  function none(esc, words) { return '<span class="quiet">' + esc(words) + '</span>'; }

  function ageWords(lead) {
    if (lead.age === null || lead.age === undefined) return lead.ageText ? String(lead.ageText) : '';
    return lead.age + (lead.age === 1 ? ' year old' : ' years old');
  }

  function detailsHtml(ctx, body) {
    var esc = ctx.esc, lead = body.lead, can = body.can || {};
    var birth = lead.birthDate
      ? esc(prettyDay(lead.birthDate)) + ' <span class="meta">' + esc(ageWords(lead)) + '</span>'
      : ageWords(lead) ? esc(ageWords(lead)) + ' <span class="meta">No date of birth yet.</span>' : none(esc, 'Not given yet');
    return '<dl class="lp-list card">' +
      row(esc, 'Student', lead.studentName ? esc(lead.studentName) : none(esc, 'No name yet')) +
      row(esc, 'Parent', lead.parentName ? esc(lead.parentName) : none(esc, 'Not given yet')) +
      row(esc, 'Date of birth', birth) +
      (can.contact ? row(esc, 'Email', lead.email ? esc(lead.email) : none(esc, 'None')) +
        (lead.secondaryEmail ? row(esc, 'Second email', esc(lead.secondaryEmail)) : '') +
        row(esc, 'Phone', lead.phone ? esc(prettyPhone(lead.phone)) : none(esc, 'None')) : '') +
      row(esc, 'School', esc(lead.school)) +
      row(esc, 'Source', esc(lead.sourceLabel)) +
      row(esc, 'Stage', esc(lead.stageLabel)) +
      row(esc, 'Added', esc(lead.created)) +
      '</dl>' +
      (can.edit ? '<div class="lp-acts"><button type="button" class="big" data-act="lp-edit">Edit details</button>' +
        (lead.stage === 'lost' ? '<button type="button" class="big" data-act="lp-reopen">Open this lead again</button>'
          : st.closing ? '' : '<button type="button" class="textbtn" data-act="lp-close-ask">Close this lead</button>') + '</div>' +
        (st.closing ? '<div class="card lp-ask" role="group" aria-label="Close this lead"><p>Close this lead? It leaves the Leads list. You can open it again later.</p>' +
          '<div class="lp-acts"><button type="button" class="big primary" data-act="lp-close-yes"' + (st.saving ? ' disabled' : '') + '>Close the lead</button><button type="button" class="big" data-act="lp-close-no">Keep it open</button></div></div>' : '') : '') +
      (st.said && !st.edit ? '<p class="info-error" role="alert">' + esc(st.said) + '</p>' : '');
  }

  function box(esc, label, id, value, extra) {
    return '<label class="lp-field">' + label + '<input id="lp-' + id + '" value="' + esc(value || '') + '"' + (extra || '') + '></label>';
  }

  function editHtml(ctx, body) {
    var esc = ctx.esc, e = st.edit;
    return '<form class="card lp-form" data-lp-form="1" onsubmit="return false">' +
      '<div class="lp-two">' + box(esc, 'Student first name', 'studentFirst', e.studentFirst, ' autocomplete="off"') + box(esc, 'Student last name', 'studentLast', e.studentLast, ' autocomplete="off"') + '</div>' +
      '<div class="lp-two">' + box(esc, 'Parent first name', 'parentFirst', e.parentFirst, ' autocomplete="off"') + box(esc, 'Parent last name', 'parentLast', e.parentLast, ' autocomplete="off"') + '</div>' +
      '<div class="lp-two">' + box(esc, 'Date of birth <em>(optional)</em>', 'birthDate', e.birthDate, ' type="date" max="' + esc(ctx.today || '') + '"') +
        (e.birthDate ? '' : box(esc, 'Age, if you do not know the date', 'age', e.age, ' inputmode="numeric" maxlength="2"')) + '</div>' +
      '<div class="lp-two">' + box(esc, 'Email', 'email', e.email, ' type="email" autocomplete="off"') + box(esc, 'Phone', 'phone', e.phone, ' type="tel" inputmode="tel" autocomplete="off"') + '</div>' +
      (st.said ? '<p class="info-error" role="alert">' + esc(st.said) + '</p>' : '') +
      '<div class="lp-acts"><button type="button" class="big primary" data-act="lp-save"' + (st.saving ? ' disabled' : '') + '>' + (st.saving ? 'Saving' : 'Save') + '</button>' +
      '<button type="button" class="big" data-act="lp-cancel"' + (st.saving ? ' disabled' : '') + '>Cancel</button></div></form>';
  }

  function firstClassHtml(ctx, body) {
    var esc = ctx.esc, c = body.firstClass;
    if (!c) return '<p class="quiet">No first class booked yet.</p>';
    var mark = { here: 'They came.', absent: 'They did not come.', waitlist: 'On the waitlist.', ahead: 'Coming up.', unmarked: 'Not marked yet.' }[c.mark] || '';
    return '<div class="card"><strong>' + esc(c.title) + '</strong><div class="meta">' + esc(c.when + ' · ' + c.school) + '</div>' + (mark ? '<div class="meta">' + esc(mark) + '</div>' : '') + '</div>';
  }

  function notesHtml(ctx, body) {
    var esc = ctx.esc, can = body.can || {};
    var list = (body.notes || []).map(function (note) {
      return '<div class="card lp-note"><p>' + esc(note.body) + '</p><span class="meta">' + esc([note.by, note.when].filter(Boolean).join(' · ')) + '</span></div>';
    }).join('');
    var add = can.note
      ? '<label class="lp-field">Add a note<textarea id="lp-note" rows="3" maxlength="4000">' + esc(st.note || '') + '</textarea></label>' +
        (st.noteSaid ? '<p class="info-error" role="alert">' + esc(st.noteSaid) + '</p>' : '') +
        '<div class="lp-acts"><button type="button" class="big primary" data-act="lp-note-save"' + (st.noteSaving ? ' disabled' : '') + '>' + (st.noteSaving ? 'Saving' : 'Save note') + '</button></div>'
      : '';
    return add + (list || '<p class="quiet">No notes yet.</p>');
  }

  function historyHtml(ctx, body) {
    var esc = ctx.esc;
    var rows = (body.history || []).map(function (one) {
      return '<li><span>' + esc(one.what) + '</span><span class="meta">' + esc([one.by, one.when].filter(Boolean).join(' · ')) + '</span></li>';
    }).join('');
    return rows ? '<ul class="lp-history card">' + rows + '</ul>' : '<p class="quiet">Nothing yet.</p>';
  }

  function messagesHtml(ctx, body) {
    var esc = ctx.esc, can = body.can || {};
    if (!can.contact) return '<p class="quiet">Your login does not open messages.</p>';
    var all = body.messages || [];
    var shown = st.more ? all : all.slice(0, 8);
    var rows = shown.map(function (m) {
      var mine = m.direction === 'sent';
      var words = m.kind ? '<em>' + esc(m.kind) + '</em>' : (m.subject ? '<strong>' + esc(m.subject) + '</strong> ' : '') + esc(m.body || '');
      return '<li class="lp-msg ' + (mine ? 'out' : 'in') + '"><span class="meta">' + esc((mine ? 'We sent' : 'They wrote') + ' · ' + (m.channel === 'sms' ? 'Text' : 'Email') + ' · ' + m.when + (mine && m.status && m.status !== 'Sent' ? ' · ' + m.status : '')) + '</span><p>' + words + '</p></li>';
    }).join('');
    return (rows ? '<ul class="lp-msgs">' + rows + '</ul>' : '<p class="quiet">No emails or texts with this lead yet.</p>') +
      (all.length > shown.length ? '<button type="button" class="textbtn" data-act="lp-more">Show all ' + all.length + ' messages</button>' : '');
  }

  function headHtml(ctx, name, about, badges) {
    var esc = ctx.esc;
    return '<div class="sheet-pin"><div class="pin-note">Lead</div><button type="button" class="sheet-close" data-act="close">' + (ctx.icon ? ctx.icon('x') : '') + ' Close</button></div>' +
      '<div class="who-head lp-head"><span class="avatar" aria-hidden="true">' + esc(String(name || 'L').slice(0, 1).toUpperCase()) + '</span><div><h1>' + esc(name) + '</h1>' +
      (about ? '<p class="lede">' + esc(about) + '</p>' : '') + (badges || '') + '</div></div>';
  }

  /** The inside of the drawer, or of the side panel on a wide screen. '' when no lead is open. */
  function html(ctx) {
    if (!st.id) return '';
    var esc = ctx.esc, body = st.data;
    if (!body) {
      var hint = st.hint || {};
      return '<div class="lead-profile" data-lead="' + esc(st.id) + '">' + headHtml(ctx, hint.name || 'Lead', hint.parent ? 'Parent ' + hint.parent : '') +
        (st.error ? '<p class="empty-state" role="alert">' + esc(st.error) + '</p>' + (/could not be opened/.test(st.error) ? '' : '<button type="button" class="big" data-act="lp-again">Try again</button>')
          : '<p class="quiet">Loading this lead.</p>') + '</div>';
    }
    var lead = body.lead, can = body.can || {};
    var badges = '<div class="lp-badges"><span class="badge">' + esc(lead.stageLabel) + '</span><span class="badge origin">' + esc(lead.sourceLabel) + '</span>' +
      (body.tags || []).map(function (tag) { return '<span class="badge lp-tag">' + esc(tag.name) + '</span>'; }).join('') + '</div>';
    var about = [lead.parentName ? 'Parent ' + lead.parentName : '', ageWords(lead), lead.school].filter(Boolean).join(' · ');
    var merged = lead.mergedInto
      ? '<div class="card lp-ask"><p>This lead was merged into ' + esc(lead.mergedInto.name) + '. Nothing was deleted.</p><div class="lp-acts"><button type="button" class="big primary" data-act="lp-open" data-id="' + esc(lead.mergedInto.id) + '">Open that lead</button></div></div>'
      : '';
    var member = lead.memberId && ctx.openMember ? '<div class="lp-acts"><button type="button" class="big primary" data-act="lp-member" data-id="' + esc(lead.memberId) + '">Open the member profile</button></div>' : '';
    var acts = lead.mergedInto || lead.memberId ? '' : '<div class="lp-acts lp-main">' +
      (can.message && ctx.compose ? '<button type="button" class="big primary" data-act="lp-message">Message</button>' : '') +
      (ctx.enroll && lead.stage !== 'lost' ? '<button type="button" class="big" data-act="lp-enroll">Enroll</button>' : '') +
      (ctx.showInList ? '<button type="button" class="big" data-act="lp-list">Show in the list</button>' : '') + '</div>';
    return '<div class="lead-profile" data-lead="' + esc(st.id) + '">' + headHtml(ctx, lead.name, about, badges) + merged + member + acts +
      '<h2>Details</h2>' + (st.edit ? editHtml(ctx, body) : detailsHtml(ctx, body)) +
      '<h2>First class</h2>' + firstClassHtml(ctx, body) +
      ((body.requests || []).length ? '<h2>Asked on the website</h2>' + body.requests.map(function (ask) {
        return '<div class="card"><strong>' + esc(ask.source + (ask.about ? ' · ' + ask.about : '')) + '</strong>' + (ask.message ? '<p>' + esc(ask.message) + '</p>' : '') + '<span class="meta">' + esc(ask.when) + '</span></div>';
      }).join('') : '') +
      '<h2>Notes</h2>' + notesHtml(ctx, body) +
      '<h2>Emails and texts</h2>' + messagesHtml(ctx, body) +
      '<h2>What happened</h2>' + historyHtml(ctx, body) +
      ((lead.mergedFrom || []).length ? '<p class="meta">Merged into this lead: ' + esc(lead.mergedFrom.map(function (one) { return one.name; }).join(', ')) + '.</p>' : '') +
      '</div>';
  }

  var FIELDS = ['studentFirst', 'studentLast', 'parentFirst', 'parentLast', 'birthDate', 'age', 'email', 'phone'];
  function startEdit() {
    var lead = st.data.lead;
    st.edit = {
      studentFirst: lead.studentFirst || '', studentLast: lead.studentLast || '', parentFirst: lead.parentFirst || '', parentLast: lead.parentLast || '',
      birthDate: lead.birthDate || '', age: lead.birthDate ? '' : (lead.age === null || lead.age === undefined ? '' : String(lead.age)),
      email: lead.email || '', phone: lead.phone ? prettyPhone(lead.phone) : '',
    };
    st.was = JSON.parse(JSON.stringify(st.edit));
    st.said = '';
  }

  function said(res, usual) {
    return (res && res.body && res.body.error && res.body.error.message) || usual;
  }

  function save(ctx, body, done) {
    if (st.saving) return;
    var id = st.id;
    st.saving = true;
    st.said = '';
    ctx.render();
    ctx.api(path(ctx, id), { method: 'PATCH', body: body }).then(function (res) {
      if (st.id !== id) return;
      st.saving = false;
      if (res && res.ok && res.body && res.body.lead) { st.data = res.body; st.edit = null; st.closing = false; if (ctx.loaded) ctx.loaded(res.body.lead); if (ctx.changed) ctx.changed(res.body.lead); if (done) done(); }
      else st.said = said(res, 'That did not save. Check the connection and try again.');
      ctx.render();
    }, function () {
      if (st.id !== id) return;
      st.saving = false;
      st.said = 'That did not save. Check the connection and try again.';
      ctx.render();
    });
  }

  function saveEdit(ctx) {
    var e = st.edit, was = st.was || {}, body = {};
    if (e.studentFirst !== was.studentFirst || e.studentLast !== was.studentLast) { body.studentFirst = e.studentFirst.trim(); body.studentLast = e.studentLast.trim(); }
    if (e.parentFirst !== was.parentFirst || e.parentLast !== was.parentLast) { body.parentFirst = e.parentFirst.trim(); body.parentLast = e.parentLast.trim(); }
    if (e.birthDate !== was.birthDate) body.birthDate = e.birthDate;
    if (!e.birthDate && e.age !== was.age) body.age = e.age.trim();
    if (e.email !== was.email) body.email = e.email.trim();
    if (e.phone !== was.phone) body.phone = e.phone.trim();
    if (!Object.keys(body).length) { st.edit = null; st.said = ''; ctx.render(); return; }
    save(ctx, body);
  }

  function saveNote(ctx) {
    var text = String(st.note || '').trim();
    if (!text) { st.noteSaid = 'Write the note first.'; ctx.render(); return; }
    if (st.noteSaving) return;
    var id = st.id;
    st.noteSaving = true;
    st.noteSaid = '';
    ctx.render();
    ctx.api(path(ctx, id, '/notes'), { method: 'POST', body: { body: text } }).then(function (res) {
      if (st.id !== id) return;
      st.noteSaving = false;
      if (res && res.ok && res.body && res.body.lead) { st.data = res.body; st.note = ''; }
      else st.noteSaid = said(res, 'The note did not save. Check the connection and try again.');
      ctx.render();
    }, function () {
      if (st.id !== id) return;
      st.noteSaving = false;
      st.noteSaid = 'The note did not save. Check the connection and try again.';
      ctx.render();
    });
  }

  /** The existing message window, opened with this lead the way a class list opens it. */
  function message(ctx) {
    var lead = st.data && st.data.lead;
    if (!lead || typeof ctx.compose !== 'function') return;
    var name = lead.name + (lead.parentName && lead.parentName !== lead.name ? ' (parent ' + lead.parentName + ')' : '');
    try {
      ctx.compose({
        channel: lead.phone ? 'sms' : 'email', replace: true,
        lead: { id: lead.id, name: lead.name, parent: lead.parentName || '', locationId: lead.locationId, hasPhone: !!lead.phone, hasEmail: !!lead.email },
        // The same mark a lead gets when it is picked from the search in New Message.
        recipients: [{ memberId: lead.id, leadId: lead.id, name: name, tag: /^trial_/.test(String(lead.stage || '')) ? 'Trial' : 'Lead' }],
      });
    } catch (err) { if (ctx.toast) ctx.toast('bad', 'The message window did not open.'); }
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('lp-') !== 0) return false;
    if (!st.id) return true;
    var lead = st.data && st.data.lead;
    if (act === 'lp-again') { load(ctx); ctx.render(); }
    else if (act === 'lp-more') { st.more = true; ctx.render(); }
    else if (act === 'lp-open') { if (ctx.openLead) ctx.openLead(el.getAttribute('data-id')); }
    else if (act === 'lp-member') { if (ctx.openMember) ctx.openMember(el.getAttribute('data-id')); }
    else if (!lead) return true;
    else if (act === 'lp-edit') { startEdit(); ctx.render(); }
    else if (act === 'lp-cancel') { st.edit = null; st.said = ''; ctx.render(); }
    else if (act === 'lp-save') saveEdit(ctx);
    else if (act === 'lp-close-ask') { st.closing = true; st.said = ''; ctx.render(); }
    else if (act === 'lp-close-no') { st.closing = false; ctx.render(); }
    else if (act === 'lp-close-yes') save(ctx, { closed: true });
    else if (act === 'lp-reopen') save(ctx, { closed: false });
    else if (act === 'lp-note-save') saveNote(ctx);
    else if (act === 'lp-message') message(ctx);
    else if (act === 'lp-enroll') { if (ctx.enroll) ctx.enroll(lead.id); }
    else if (act === 'lp-list') { if (ctx.showInList) ctx.showInList(lead); }
    return true;
  }

  /** Typing in a box of this page. Returns true when the box was its own. */
  function onInput(target, ctx) {
    var id = String((target && target.id) || '');
    if (id.indexOf('lp-') !== 0 || !st.id) return false;
    if (id === 'lp-note') { st.note = target.value; return true; }
    var key = id.slice(3);
    if (st.edit && FIELDS.indexOf(key) >= 0) {
      var hadDate = !!st.edit.birthDate;
      st.edit[key] = target.value;
      // The age box shows only while there is no date, so it comes and goes with the date.
      if (key === 'birthDate' && hadDate !== !!target.value) { if (target.value) st.edit.age = ''; ctx.render(); }
    }
    return true;
  }

  root.CrmLeadProfile = { open: open, close: close, openId: openId, typed: typed, html: html, handle: handle, onInput: onInput, reload: function (ctx) { if (st.id) load(ctx); } };
})(typeof window !== 'undefined' ? window : globalThis);
