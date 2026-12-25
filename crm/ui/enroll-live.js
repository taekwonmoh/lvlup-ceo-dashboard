/**
 * Enrolling when the desk is live. One form for a new family, a brother or sister, a lead, and a
 * website sign-up. Prices come from the school's own list. The desk says "enrolled" only after the
 * server saved the family, the student and the membership together. The practice version is enroll.js.
 */
(function (root) {
  'use strict';

  var at = null;
  var ctx = null;
  var timer = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
  function day(iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); }
  function said(res, fallback) { return res.offline ? 'You are offline. Nothing was saved.' : (res.body && res.body.error && res.body.error.message) || fallback; }
  function price(plan) { return money(plan.amountCents) + (plan.interval === 'every_4_weeks' ? ' every 4 weeks' : ' a month'); }
  function field(label, key, value, attrs) {
    return '<label class="en-field"><span>' + label + '</span><input data-enl="' + key + '" value="' + esc(value) + '"' + (attrs || '') + '></label>';
  }
  function button(act, label, cls, extra) { return '<button type="button" class="en-btn ' + cls + '" data-enl-act="' + act + '"' + (extra || '') + (at.busy ? ' disabled' : '') + '>' + label + '</button>'; }

  function blank(schoolId) {
    return {
      kind: 'member', schoolId: schoolId, plans: null, plansFailed: false, requests: [], requestId: '', leadId: '', leadName: '', leadQuery: '', hits: null, age: '',
      guardian: { firstName: '', lastName: '', email: '', phone: '' }, students: [{}], firstPaymentOn: ctx.today, trialOn: '', discountPercent: '',
      busy: false, error: '', done: null, note: '',
    };
  }

  /** `kind` 'trial' opens on the lead form. The trial date always starts blank, because a lead may not want a trial yet. */
  function open(context, schoolId, kind) {
    ctx = context;
    at = blank(schoolId && schoolId !== 'all' ? schoolId : ctx.schools[0].id);
    if (kind === 'trial') at.kind = 'trial';
    var host = document.getElementById('enroll-desk-root');
    if (!host) { host = document.createElement('div'); host.id = 'enroll-desk-root'; document.body.appendChild(host); }
    host.oninput = onInput;
    host.onchange = onChange;
    host.onclick = onClick;
    document.addEventListener('keydown', onKey);
    loadSchool();
  }
  function close() {
    var host = document.getElementById('enroll-desk-root');
    if (host) host.remove();
    document.removeEventListener('keydown', onKey);
    at = null;
  }
  function onKey(event) { if (event.key === 'Escape' && !(at && at.busy)) close(); }

  function loadSchool() {
    var mine = at;
    var school = at.schoolId;
    at.plans = null;
    at.plansFailed = false;
    render();
    ctx.api('/v1/enroll/plans?locationId=' + encodeURIComponent(school)).then(function (res) {
      if (at !== mine || at.schoolId !== school) return;
      if (res.ok && res.body && res.body.plans) at.plans = res.body.plans; else at.plansFailed = true;
      render();
    });
    ctx.api('/v1/enroll/requests?locationId=' + encodeURIComponent(school)).then(function (res) {
      if (at !== mine || at.schoolId !== school) return;
      at.requests = (res.ok && res.body && res.body.requests) || [];
      render();
    });
  }

  function fill(from) {
    at.guardian = Object.assign({ firstName: '', lastName: '', email: '', phone: '' }, from.guardian);
    at.students = (from.students && from.students.length ? from.students : [{}]).map(function (s) {
      return { firstName: s.firstName, lastName: s.lastName, birthDate: s.birthDate || '', planId: from.planId || '' };
    });
  }

  function waitingHtml() {
    if (!at.requests.length || at.requestId || at.leadId) return '';
    return '<div class="en-label">Sign-ups waiting (' + at.requests.length + ')</div>' + at.requests.map(function (r) {
      return '<div class="en-chip-member"><strong>' + esc(r.students.map(function (s) { return [s.firstName, s.lastName].filter(Boolean).join(' '); }).join(', ')) + '</strong>' +
        '<span class="en-chip-meta">' + esc([r.guardian.firstName + ' ' + r.guardian.lastName, r.planName, r.prepay ? 'wants to pay for 12 months' : '', 'asked ' + day(r.askedOn)].filter(Boolean).join(' · ')) + '</span>' +
        '<div class="en-actions">' + button('use-request', 'Fill in the form', 'primary', ' data-id="' + esc(r.id) + '"') + button('drop-request', 'Remove', 'ghost', ' data-id="' + esc(r.id) + '"') + '</div></div>';
    }).join('');
  }

  function leadHtml() {
    if (at.leadId) {
      return '<div class="en-chip-member"><strong>' + esc(at.leadName) + '</strong><span class="en-chip-meta">From your leads</span>' +
        '<button type="button" class="en-drop" data-enl-act="lead-clear">Clear</button></div>';
    }
    if (at.requestId) return '';
    var hits = at.hits === null ? '' : '<div class="en-hits">' + (at.hits.length ? at.hits.map(function (h) {
      return '<button type="button" class="en-hit" data-enl-act="lead-pick" data-id="' + esc(h.id) + '"><strong>' + esc(h.name) + '</strong><span>' + esc([h.guardianName, h.stage].filter(Boolean).join(' · ')) + '</span></button>';
    }).join('') : '<p class="en-hit-empty">No matching leads.</p>') + '</div>';
    return field(at.kind === 'trial' ? 'Find the lead' : 'Already a lead? <em>(optional)</em>', 'leadQuery', at.leadQuery, ' placeholder="Type a name" autocomplete="off"') + '<div data-enl-hits>' + hits + '</div>';
  }

  function studentHtml(s, i) {
    var plans = at.plans || [];
    return '<div class="en-review"><div class="en-label">' + (at.students.length > 1 ? 'Student ' + (i + 1) : 'Student') + '</div>' +
      field('First name', 's' + i + '.firstName', s.firstName) + field('Last name', 's' + i + '.lastName', s.lastName) +
      field('Birthday', 's' + i + '.birthDate', s.birthDate, ' type="date" max="' + ctx.today + '"') +
      '<label class="en-field"><span>Membership</span><select data-enl="s' + i + '.planId"><option value="">' + (at.plans ? 'Pick one' : at.plansFailed ? 'Could not load memberships' : 'Loading…') + '</option>' +
      plans.map(function (p) { return '<option value="' + esc(p.planId) + '"' + (p.planId === s.planId ? ' selected' : '') + '>' + esc(p.name + ', ' + price(p)) + '</option>'; }).join('') + '</select></label>' +
      (at.students.length > 1 ? '<button type="button" class="en-drop" data-enl-act="student-drop" data-i="' + i + '">Remove this student</button>' : '') + '</div>';
  }

  function memberHtml() {
    var g = at.guardian;
    return waitingHtml() + leadHtml() +
      '<div class="en-label">Parent</div>' + field('First name', 'g.firstName', g.firstName) + field('Last name', 'g.lastName', g.lastName) +
      field('Email', 'g.email', g.email, ' type="email"') + field('Phone', 'g.phone', g.phone, ' type="tel"') +
      '<p class="en-note">If this parent is already on file, the student is added to the same family.</p>' +
      at.students.map(studentHtml).join('') +
      '<div class="en-actions">' + button('student-add', 'Add another child', 'ghost') + '</div>' +
      (at.plansFailed ? '<div class="en-actions">' + button('plans-retry', 'Load memberships again', 'ghost') + '</div>' : '') +
      field('First payment date', 'firstPaymentOn', at.firstPaymentOn, ' type="date" min="' + ctx.today + '"') +
      field('Discount % <em>(school lead or admin)</em>', 'discountPercent', at.discountPercent, ' inputmode="numeric" placeholder="0"') +
      '<p class="en-note">Nothing is charged when you press Enroll.</p>' + errorHtml() +
      '<div class="en-actions">' + button('enroll', at.busy ? 'Saving…' : 'Enroll', 'primary') + '</div>' +
      (at.leadId ? '<div class="en-actions">' + button('text-link', 'Text the form to the parent', 'ghost') + '</div>' : '');
  }
  function errorHtml() {
    return (at.error ? '<p class="en-need" role="alert">' + esc(at.error) + '</p>' : '') + (at.note ? '<p class="en-text-note" role="status">' + esc(at.note) + '</p>' : '');
  }
  function trialHtml() {
    if (at.leadId) {
      return leadHtml() + field('Trial class date', 'trialOn', at.trialOn, ' type="date" min="' + ctx.today + '"') + errorHtml() +
        '<div class="en-actions">' + button('trial', at.busy ? 'Saving…' : 'Book the trial', 'primary') + '</div>';
    }
    var g = at.guardian;
    var s = at.students[0];
    return leadHtml() + '<div class="en-label">Or add somebody new</div>' +
      field('Student’s first name', 's0.firstName', s.firstName, ' autocomplete="off"') + field('Student’s last name', 's0.lastName', s.lastName, ' autocomplete="off"') +
      field('Age <em>(optional)</em>', 'age', at.age, ' inputmode="numeric" maxlength="2"') +
      field('Parent’s first name', 'g.firstName', g.firstName, ' autocomplete="off"') + field('Parent’s last name', 'g.lastName', g.lastName, ' autocomplete="off"') +
      field('Phone', 'g.phone', g.phone, ' type="tel"') + field('Email', 'g.email', g.email, ' type="email"') +
      field('Trial class date <em>(leave blank if they have not picked one)</em>', 'trialOn', at.trialOn, ' type="date" min="' + ctx.today + '"') +
      '<p class="en-note">Nothing is sent to the family.</p>' + errorHtml() +
      '<div class="en-actions">' + button('new-lead', at.busy ? 'Saving…' : 'Save the lead', 'primary') + '</div>';
  }
  function doneHtml() {
    var d = at.done;
    if (d.lead && !d.trialOn) return '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>' + esc(d.name) + ' is in Leads.</strong></div></div>' + '<div class="en-actions">' + button('close', 'Done', 'primary') + button('again', 'Add another', 'ghost') + '</div>';
    if (d.trialOn) return '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>' + esc(d.name) + ' has a trial on ' + esc(day(d.trialOn)) + '.</strong></div></div>' + '<div class="en-actions">' + button('close', 'Done', 'primary') + '</div>';
    return '<div class="en-done"><div class="en-done-mark">✓</div><div>' + d.members.map(function (m) {
      return '<strong>' + esc(m.name) + ' is enrolled.</strong><span class="en-note">' + esc(m.planName + ', ' + money(m.amountCents)) + '</span>';
    }).join('') + '</div></div>' +
      (d.existingFamily ? '<p>Added to the family already on file. The contact details on file were kept.</p>' : '') +
      (d.members.every(function (m) { return m.amountCents === 0; }) ? '<p>Nothing to pay with this discount.</p>'
        : d.billingReady && d.autoBilling ? '<p>First payment: ' + esc(day(d.firstPaymentOn)) + '. Save a card on the profile before then.</p>'
        : d.billingReady ? '<p class="en-need">First payment due: ' + esc(day(d.firstPaymentOn)) + '. Automatic billing is not on at this school yet, so no card will be charged. Take the payment at the desk.</p>'
        : '<p class="en-need">Payments are not set up yet. This membership will not be charged until billing is set up for it.</p>') +
      '<p>Next: open the profile to sign the waiver and save a card.</p>' +
      '<div class="en-actions">' + button('profile', 'Open the profile', 'primary') + button('again', 'Enroll another', 'ghost') + '</div>';
  }

  function render() {
    var host = document.getElementById('enroll-desk-root');
    if (!host || !at) return;
    var old = host.querySelector('.en-scroll');
    var top = old ? old.scrollTop : 0;
    host.innerHTML = '<div class="en-overlay"><div class="en-sheet" role="dialog" aria-label="' + (at.kind === 'trial' ? 'Add a lead or trial' : 'Enroll a student') + '"><div class="en-head"><div><h2>' + (at.kind === 'trial' ? 'Add a lead or trial' : 'Enroll a student') + '</h2></div>' +
      '<button type="button" class="en-x" data-enl-act="close" aria-label="Close">×</button></div><div class="en-scroll enl">' + (at.done ? doneHtml() :
      '<div class="en-chips">' + [['member', 'New member'], ['trial', 'Lead or free trial']].map(function (k) {
        return '<button type="button" class="en-chip' + (at.kind === k[0] ? ' on' : '') + '" data-enl-act="kind" data-id="' + k[0] + '">' + k[1] + '</button>';
      }).join('') + '</div>' +
      '<label class="en-field"><span>School</span><select data-enl="schoolId">' + ctx.schools.map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === at.schoolId ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('') + '</select></label>' +
      (at.kind === 'trial' ? trialHtml() : memberHtml())) + '</div></div></div>';
    host.querySelector('.en-scroll').scrollTop = at.done ? 0 : top;
    var alert = at.error && host.querySelector('[role=alert]');
    if (alert) alert.scrollIntoView({ block: 'nearest' });
  }

  function onInput(event) {
    var key = event.target.getAttribute('data-enl');
    if (!key || !at) return;
    var value = event.target.value;
    var parts = key.split('.');
    if (parts[0] === 'g') at.guardian[parts[1]] = value;
    else if (/^s\d+$/.test(parts[0])) at.students[Number(parts[0].slice(1))][parts[1]] = value;
    else if (key !== 'schoolId') at[key] = value;
    if (key === 'leadQuery') findLeads(value);
  }
  function onChange(event) {
    if (event.target.getAttribute('data-enl') !== 'schoolId') return;
    at.schoolId = event.target.value;
    at.students.forEach(function (s) { s.planId = ''; });
    at.leadId = ''; at.requestId = ''; at.requests = []; at.hits = null; at.leadQuery = ''; at.error = '';
    loadSchool();
  }
  function findLeads(value) {
    clearTimeout(timer);
    var q = value.trim();
    if (q.length < 2) { at.hits = null; document.querySelector('[data-enl-hits]').innerHTML = ''; return; }
    var mine = at;
    timer = setTimeout(function () {
      ctx.api('/v1/leads/search?q=' + encodeURIComponent(q) + '&limit=10').then(function (res) {
        if (at !== mine || at.leadQuery.trim() !== q) return;
        at.hits = ((res.ok && res.body && res.body.leads) || []).filter(function (h) { return h.locationId === at.schoolId; });
        render();
        var box = document.querySelector('[data-enl="leadQuery"]');
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      });
    }, 250);
  }

  function send(path, options, fallback, done) {
    var mine = at;
    at.busy = true;
    at.error = '';
    at.note = '';
    render();
    ctx.api(path, options).then(function (res) {
      if (at !== mine) return;
      at.busy = false;
      if (res.ok && res.body && !res.body.error && !res.body.disabled) done(res.body); else at.error = said(res, fallback);
      render();
    });
  }
  function textLink() {
    var plan = (at.students[0] || {}).planId || '';
    send('/v1/enroll/link', { method: 'POST', body: { leadId: at.leadId, path: 'new', school: at.schoolId, plan: plan, start: at.firstPaymentOn } }, 'The link was not made. Try again.', function (body) {
      if (!body.token) { at.error = 'Links are not set up yet. Fill in the form here.'; return; }
      var page = location.origin + location.pathname.replace(/(preview\/)?[^/]*$/, 'preview/enroll.html');
      var url = page + '?api=' + encodeURIComponent(ctx.apiBase()) + '#d=' + encodeURIComponent(JSON.stringify({ t: body.token, school: at.schoolId, plan: plan }));
      send('/v1/enroll/text-link', { method: 'POST', body: { locationId: at.schoolId, url: url, leadId: at.leadId, path: 'new' } }, 'The text was not sent. Try again.', function (sent) {
        if (sent.sent) at.note = 'Text sent. When the parent finishes, it shows here under Sign-ups waiting.';
        else at.error = 'The text was not sent.' + (sent.status === 'deferred' ? ' It is outside texting hours.' : '');
      });
    });
  }

  function onClick(event) {
    if (event.target.classList.contains('en-overlay')) { if (!at.busy) close(); return; }
    var el = event.target.closest('[data-enl-act]');
    if (!el || !at) return;
    var act = el.getAttribute('data-enl-act');
    var id = el.getAttribute('data-id');
    if (act === 'close') { if (!at.busy) close(); return; }
    if (at.busy) return;
    if (act === 'kind') { at.kind = id; at.error = ''; render(); return; }
    if (act === 'plans-retry') { loadSchool(); return; }
    if (act === 'student-add') { at.students.push({ lastName: at.students[0].lastName, planId: '' }); render(); return; }
    if (act === 'student-drop') { at.students.splice(Number(el.getAttribute('data-i')), 1); render(); return; }
    if (act === 'lead-clear') { at.leadId = ''; at.leadQuery = ''; at.hits = null; render(); return; }
    if (act === 'lead-pick') {
      send('/v1/enroll/lead/' + encodeURIComponent(id), {}, 'That lead could not be opened. Try again.', function (body) {
        fill(body);
        at.leadId = body.leadId;
        at.leadName = [body.students[0].firstName, body.students[0].lastName].filter(Boolean).join(' ') || body.guardian.firstName;
        at.hits = null;
      });
      return;
    }
    if (act === 'use-request') {
      var picked = at.requests.filter(function (r) { return r.id === id; })[0];
      fill(picked);
      at.requestId = picked.id;
      at.leadId = picked.leadId || '';
      at.leadName = picked.students[0].firstName + ' ' + picked.students[0].lastName;
      render();
      return;
    }
    if (act === 'drop-request') {
      if (!root.confirm('Remove this sign-up? The family is not told.')) return;
      send('/v1/enroll/requests/' + encodeURIComponent(id) + '/decline', { method: 'POST', body: {} }, 'That was not removed. Try again.', function () {
        at.requests = at.requests.filter(function (r) { return r.id !== id; });
      });
      return;
    }
    if (act === 'text-link') { textLink(); return; }
    if (act === 'trial') {
      if (!at.leadId) return;
      if (!at.trialOn) { at.error = 'Pick the trial date.'; render(); return; }
      send('/v1/enroll/from-lead', { method: 'POST', body: { leadId: at.leadId, path: 'trial', trialOn: at.trialOn } }, 'The trial was not saved. Try again.', function (body) {
        at.done = { trialOn: body.trialOn, name: at.leadName };
        if (ctx.leadSaved) ctx.leadSaved();
      });
      return;
    }
    if (act === 'new-lead') {
      send('/v1/enroll/new-lead', { method: 'POST', body: {
        locationId: at.schoolId, guardian: at.guardian, student: { firstName: at.students[0].firstName, lastName: at.students[0].lastName }, age: at.age, trialOn: at.trialOn,
      } }, 'The lead was not saved. Try again.', function (body) {
        if (body.persisted !== true) { at.error = 'The lead was not saved. Try again.'; return; }
        at.done = { lead: true, trialOn: body.trialOn, name: body.name };
        if (ctx.leadSaved) ctx.leadSaved();
      });
      return;
    }
    if (act === 'enroll') {
      send('/v1/enroll/household', { method: 'POST', body: {
        locationId: at.schoolId, guardian: at.guardian, students: at.students, firstPaymentOn: at.firstPaymentOn, discountPercent: at.discountPercent,
        leadId: at.leadId || null, requestId: at.requestId || null,
      } }, 'Nothing was saved. Try again.', function (body) {
        if (!body.persisted) { at.error = 'Nothing was saved. Try again.'; return; }
        at.done = body;
        ctx.reload();
      });
      return;
    }
    if (act === 'again') { var kind = at.kind; at = blank(at.schoolId); at.kind = kind; loadSchool(); return; }
    if (act === 'profile') { var memberId = at.done.members[0].memberId; close(); ctx.openProfile(memberId); }
  }

  /** The page a parent opens from the text. It asks for the family's details and nothing else. */
  function mountPhone(hostId) {
    var host = document.getElementById(hostId);
    var claims = null;
    try { claims = JSON.parse(decodeURIComponent((location.hash.split('#d=')[1]) || '')); } catch (err) { claims = null; }
    var api = new URLSearchParams(location.search).get('api') || '';
    if (!host || !api) return false;
    if (!claims || !claims.t || !root.CrmStaffEnv || !root.CrmStaffEnv.permitted(api)) {
      host.innerHTML = '<div class="enp lvlup"><div class="enp-card"><h2>This link does not work</h2><p>Ask the school to text you a new one.</p></div></div>';
      return true;
    }
    var form = { child: '', birthDate: '', parent: '', email: '', phone: '' };
    var state = { busy: false, error: '', done: false };
    function draw() {
      host.innerHTML = '<div class="enp lvlup">' + (state.done
        ? '<div class="enp-done"><div class="enp-check">✓</div><h1>We got it</h1><p>The school will finish signing up ' + esc(form.child) + ' with you. You are not enrolled yet, and nothing was charged.</p></div>'
        : '<div class="enp-intro"><h1 class="enp-h1">Finish signing up</h1><p class="enp-sub">Check these details and send them to the school. No payment is taken here.</p></div><div class="enp-card">' +
          [['child', 'Student’s first and last name', 'text'], ['birthDate', 'Student’s birthday', 'date'], ['parent', 'Your first and last name', 'text'], ['email', 'Your email', 'email'], ['phone', 'Your mobile number', 'tel']].map(function (f) {
            return '<label class="enp-field"><span>' + f[1] + '</span><input type="' + f[2] + '" name="' + f[0] + '" value="' + esc(form[f[0]]) + '"></label>';
          }).join('') + '</div>' + (state.error ? '<p class="en-need" role="alert">' + esc(state.error) + '</p>' : '') +
          '<button type="button" class="enp-submit"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Sending…' : 'Send to the school') + '</button>') + '</div>';
      var send = host.querySelector('.enp-submit');
      if (send) send.onclick = submit;
    }
    host.oninput = function (event) { form[event.target.name] = event.target.value; };
    function call(path, options) {
      return root.fetch(api + path, options).then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); }).catch(function () { return { ok: false, body: {} }; });
    }
    function submit() {
      state.busy = true; state.error = ''; draw();
      call('/v1/public/enroll/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ token: claims.t }, form)) }).then(function (res) {
        state.busy = false;
        if (res.ok && res.body.persisted) state.done = true;
        else state.error = (res.body.error && res.body.error.message) || 'This was not sent. Try again, or call the school.';
        draw();
      });
    }
    draw();
    call('/v1/public/enroll/prefill?t=' + encodeURIComponent(claims.t), {}).then(function (res) {
      if (!res.ok) { state.error = (res.body.error && res.body.error.code === 'link_expired') ? 'This link is too old. Ask the school for a new one.' : ''; draw(); return; }
      ['child', 'parent', 'email', 'phone'].forEach(function (key) { if (!form[key]) form[key] = res.body[key] || ''; });
      draw();
    });
    return true;
  }

  root.CrmEnrollLive = { open: open, mountPhone: mountPhone };
})(window);
