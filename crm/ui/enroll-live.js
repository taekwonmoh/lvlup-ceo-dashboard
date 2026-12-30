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
  var quoteTimer = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function day(iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); }
  function said(res, fallback) { return res.offline ? 'The CRM did not answer. ' + fallback : (res.body && res.body.error && res.body.error.message) || fallback; }
  function price(plan) { return money(plan.amountCents) + ' ' + plan.pays; }
  function listed(id) { return (at.plans || []).concat(at.oldPlans || []).filter(function (p) { return p.planId === id; })[0]; }
  function field(label, key, value, attrs) {
    return '<label class="en-field"><span>' + label + '</span><input data-enl="' + key + '" value="' + esc(value) + '"' + (attrs || '') + '></label>';
  }
  function button(act, label, cls, extra) { return '<button type="button" class="en-btn ' + cls + '" data-enl-act="' + act + '"' + (extra || '') + (at.busy ? ' disabled' : '') + '>' + label + '</button>'; }

  function blank(schoolId) {
    return {
      kind: 'member', schoolId: schoolId, plans: null, canSeeOld: false, oldPlans: null, quote: null, plansFailed: false, requests: [], requestId: '', leadId: '', leadName: '', leadQuery: '', hits: null, age: '', birthDate: '',
      guardian: { firstName: '', lastName: '', email: '', phone: '' }, existing: '', students: [{}], firstPaymentOn: ctx.today, trialOn: '', discountPercent: '',
      classes: null, classesFailed: false, classId: '', hereNow: false, walkIn: false, markFirst: null, visitNote: '', busy: false, error: '', done: null, note: '',
    };
  }

  /* A new lead is asked for the date of birth once the server says it keeps one (the switch lead_birth_date).
   * Until then, and on a server from before it, the form asks for the age as it always did. */
  var birthOn = false;
  var birthAsked = false;
  function askBirth() {
    if (birthAsked) return;
    birthAsked = true;
    ctx.api('/v1/leads/options').then(function (res) {
      birthOn = !!(res && res.ok && res.body && res.body.birthDate === true);
      if (at && birthOn && !at.done) render();
    }, function () { birthAsked = false; });
  }
  /** Whole years on the school's day, from a date of birth. */
  function yearsOf(day) {
    var born = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
    var now = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ctx.today || ''));
    if (!born || !now || String(day) > String(ctx.today)) return null;
    var years = Number(now[1]) - Number(born[1]) - (now[2] + now[3] < born[2] + born[3] ? 1 : 0);
    return years >= 0 && years <= 120 ? years : null;
  }
  /** The age of somebody new: from the date of birth when the form asks for one, else as typed. */
  function typedYears() {
    if (birthOn) return at.birthDate ? yearsOf(at.birthDate) : null;
    return /^\d+$/.test(at.age.trim()) ? Number(at.age) : null;
  }
  function ageToSend() { var years = typedYears(); return birthOn ? (years == null ? '' : String(years)) : at.age; }

  /** With `leadId` it opens filled in for that lead. `kind` 'trial' opens on the lead form, and 'walk-in' opens it for somebody standing at the desk. The trial date always starts blank, because a lead may not want a trial yet. */
  function open(context, schoolId, leadId, kind) {
    ctx = context;
    at = blank(schoolId && schoolId !== 'all' ? schoolId : ctx.schools[0].id);
    if (kind === 'trial' || kind === 'walk-in') at.kind = 'trial';
    at.walkIn = at.hereNow = kind === 'walk-in';
    var host = document.getElementById('enroll-desk-root');
    if (!host) { host = document.createElement('div'); host.id = 'enroll-desk-root'; document.body.appendChild(host); }
    host.oninput = onInput;
    host.onchange = onChange;
    host.onclick = onClick;
    document.addEventListener('keydown', onKey);
    if (root.addEventListener) root.addEventListener('beforeunload', onLeave);
    loadSchool();
    askBirth();
    if (leadId) pickLead(leadId);
  }
  function close() {
    var host = document.getElementById('enroll-desk-root');
    if (host) host.remove();
    document.removeEventListener('keydown', onKey);
    if (root.removeEventListener) root.removeEventListener('beforeunload', onLeave);
    at = null;
  }
  function unsaved() { return !!at && at.typed === true && !at.done; }
  /** Back, Escape, the X and a tap beside the form. Typing is not thrown away without a question. */
  function askClose() {
    if (at && at.busy) return;
    if (unsaved() && !root.confirm('Close without saving? What you typed will be gone.')) return;
    close();
  }
  function onKey(event) { if (event.key === 'Escape') askClose(); }
  /** Leaving the CRM with the form open. The browser asks in its own words. */
  function onLeave(event) { if (unsaved()) { event.preventDefault(); event.returnValue = ''; } }

  function loadSchool(old) {
    var mine = at;
    var school = at.schoolId;
    at.plans = null;
    at.oldPlans = null;
    at.quote = null;
    at.plansFailed = false;
    render();
    ctx.api('/v1/enroll/plans?locationId=' + encodeURIComponent(school) + (old ? '&old=1' : '')).then(function (res) {
      if (at !== mine || at.schoolId !== school) return;
      if (res.ok && res.body && res.body.plans) { at.plans = res.body.plans; at.oldPlans = res.body.oldPlans || null; at.canSeeOld = res.body.canSeeOld === true; dropUnlisted(''); } else at.plansFailed = true;
      render();
      askQuote();
    });
    loadClasses();
    ctx.api('/v1/enroll/requests?locationId=' + encodeURIComponent(school)).then(function (res) {
      if (at !== mine || at.schoolId !== school) return;
      at.requests = (res.ok && res.body && res.body.requests) || [];
      render();
    });
  }

  /** The free first classes at this school. A school with none marked keeps the plain date box. */
  function loadClasses() {
    var first = root.CrmFirstClass;
    var mine = at;
    var asked = at.schoolId + '|' + at.leadId;
    at.classesAsked = asked;
    at.classId = '';
    at.markFirst = null;
    at.classesFailed = false;
    if (!first || !first.here(at.schoolId)) { at.classes = []; return; }
    at.classes = null;
    ctx.api('/v1/first-classes/open?locationId=' + encodeURIComponent(at.schoolId) + '&leadId=' + encodeURIComponent(at.leadId)).then(function (res) {
      if (at !== mine || at.classesAsked !== asked) return;
      at.classes = (res.ok && res.body && res.body.classes) || [];
      at.classesFailed = !(res.ok && res.body && res.body.classes);
      at.leadAge = res.body && res.body.age;
      render();
    });
  }
  function classRows() {
    var typed = at.leadId ? at.leadAge : typedYears();
    return (at.classes || []).map(function (row) {
      return Object.assign({}, row, { fits: typed == null || ((row.ageMin == null || typed >= row.ageMin) && (row.ageMax == null || typed <= row.ageMax)) });
    });
  }
  function pickedClass() { return classRows().filter(function (row) { return row.id === at.classId; })[0] || null; }
  /** Here can be marked from two hours before class. The server checks it again. */
  function canMarkNow(row) { return !!row && Date.now() >= new Date(row.startsAt).getTime() - 7200000; }
  function classOptions() { return root.CrmFirstClass.optionsHtml(classRows(), at.classId, at.leadId ? 'Pick a class' : 'They have not picked one'); }
  function classNote() {
    var row = pickedClass();
    var warn = row ? root.CrmFirstClass.warning(row, at.leadId ? at.leadName : at.students[0].firstName) : '';
    var years = at.leadId ? at.leadAge : typedYears();
    var sends = row && !(years >= 18) ? row.confirms : null;
    var told = sends && [sends.email ? 'email' : '', sends.text ? 'text' : ''].filter(Boolean).join(' and ');
    var now = canMarkNow(row);
    return (warn ? '<p class="en-need" role="status">' + esc(warn) + '</p>' : '') +
      (now ? '<label class="en-check"><input type="checkbox" data-enl="hereNow"' + (at.hereNow ? ' checked' : '') + '> Mark here now</label>' : '') +
      '<p class="en-note">' + (row && told && !(now && at.hereNow) ? 'The family gets the booking confirmation by ' + told + '.' : 'Nothing is sent to the family.') + '</p>';
  }
  function classField() {
    if (at.classes === null) return '<p class="en-note">Loading classes…</p>';
    return '<label class="en-field"><span>First class' + (at.leadId ? '' : ' <em>(leave blank if they have not picked one)</em>') + '</span><select data-enl="classId">' + classOptions() + '</select></label>' +
      '<div data-enl-class>' + classNote() + '</div>';
  }
  /** Typing an age changes which classes fit. Only the list and its note are drawn again. */
  function paintClasses() {
    var host = document.getElementById('enroll-desk-root');
    var list = host && host.querySelector('[data-enl="classId"]');
    if (!list) return;
    list.innerHTML = classOptions();
    paintClassNote();
  }
  function paintClassNote() {
    var host = document.getElementById('enroll-desk-root');
    var note = host && host.querySelector('[data-enl-class]');
    if (note) note.innerHTML = classNote();
    var go = host && host.querySelector('[data-enl-act="book-class"], [data-enl-act="new-lead"]');
    if (go) go.textContent = goLabel();
  }
  function goLabel() {
    if (at.busy) return 'Saving…';
    var row = pickedClass();
    if (row) return root.CrmFirstClass.warning(row, '') ? 'Book anyway' : 'Book the class';
    return at.leadId ? 'Book the class' : 'Save the lead';
  }
  /** An older class nobody marked would count as the first one, so it is asked about first. */
  function markFirstHtml() {
    return !at.markFirst ? '' : '<div class="en-review" role="group"><p role="alert">' + esc(at.markFirst.message) + '</p><div class="en-actions">' + button('mark-first', 'Yes, they came', 'primary', ' data-id="here"') + button('mark-first', 'No', 'ghost', ' data-id="absent"') + '</div></div>';
  }
  function bookClass() {
    var row = pickedClass();
    if (!row) { at.error = 'Pick a class.'; render(); return; }
    var g = at.guardian;
    var s = at.students[0];
    var body = { classId: row.id, overFull: row.full, anyAge: !row.fits, here: canMarkNow(row) && at.hereNow, note: at.visitNote };
    if (at.leadId) body.leadId = at.leadId;
    else {
      body.locationId = at.schoolId;
      body.parent = { first: g.firstName, last: g.lastName, phone: g.phone, email: g.email };
      body.student = { first: s.firstName, last: s.lastName, age: ageToSend() };
      if (birthOn && at.birthDate) body.student.birthDate = at.birthDate;
    }
    at.markFirst = null;
    send('/v1/first-classes/book', { method: 'POST', body: body }, 'The class was not booked. Try again.', function (saved) {
      at.done = { first: saved };
      if (ctx.leadSaved) ctx.leadSaved();
    }, 'No answer came back, so the class may have been booked. Look at the class list before you try again.', function (res) {
      var error = (res.body && res.body.error) || {};
      if (error.code === 'mark_first' && res.body.mark) { at.markFirst = Object.assign({ message: error.message }, res.body.mark); at.error = ''; }
      // Somebody took a spot meanwhile, so the next press is "Book anyway".
      if (error.code === 'full') at.classes.forEach(function (item) { if (item.id === row.id) { item.full = true; item.taken = Math.max(item.taken, item.spots); } });
    });
  }

  /** A request can name a price that is no longer for sale. Nobody is enrolled in it without picking it. */
  function dropUnlisted(asked) {
    if (!at.plans) return;
    at.students.forEach(function (s) {
      if (!s.planId || listed(s.planId)) return;
      s.planId = '';
      at.note = 'They asked for ' + (asked || at.askedFor || 'a membership') + ', which is not on the list now. Pick a membership.';
    });
  }

  /** What will be billed, and when, worked out by the server from the boxes on the form now. `keep` leaves the old box up until the new one is here. */
  function askQuote(keep) {
    clearTimeout(quoteTimer);
    var mine = at;
    if (!at || at.done || at.kind !== 'member') return;
    var priced = at.students.filter(function (s) { return s.planId; });
    var ask = at.quoteAsked = (at.quoteAsked || 0) + 1;
    at.quote = null;
    if (!keep) paintQuote();
    if (!priced.length || !at.firstPaymentOn) return;
    quoteTimer = setTimeout(function () {
      ctx.api('/v1/enroll/quote', { method: 'POST', body: {
        locationId: mine.schoolId, firstPaymentOn: mine.firstPaymentOn, discountPercent: mine.discountPercent, guardian: mine.guardian, leadId: mine.leadId || null, requestId: mine.requestId || null,
        students: priced.map(function (s) { return { firstName: s.firstName, lastName: s.lastName, birthDate: s.birthDate, planId: s.planId, introOn: s.introOn }; }),
      } }).then(function (res) {
        if (at !== mine || at.quoteAsked !== ask) return;
        // The form was open past midnight, so the answer was for another day. Ask again.
        if (codeOf(res) === 'bad_intro_day' && dropAnswers()) { askQuote(); return; }
        at.quote = res.ok && res.body && res.body.lines ? res.body : { error: said(res, 'The price could not be worked out.') };
        at.quotedFor = priced;
        paintQuote();
      });
    }, 250);
  }
  function codeOf(res) { return (res.body && res.body.error && res.body.error.code) || ''; }
  function dropAnswers() {
    var had = at.students.filter(function (s) { return s.introOn; });
    had.forEach(function (s) { s.introOn = ''; });
    return had.length > 0;
  }
  /** Who is on the form decides the same-day intro credit. A school without the offer has nothing to look up again. */
  function askIntro() {
    if (at.quote && at.quote.lines && !at.quote.lines.some(function (line) { return line.intro; })) return;
    askQuote(true);
  }
  function minus(label, cents) { return '<div class="en-review-row off"><span>' + label + '</span><span>−' + money(cents) + '</span></div>'; }
  function shortDay(iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); }

  /** "Was their intro class today?" Nothing is picked until somebody picks it. */
  function introAskHtml(intro, s) {
    var i = at.students.indexOf(s);
    var id = 'enl-intro-' + i;
    var picks = intro.days.map(function (iso) { return [iso, intro.days.length === 1 ? 'Yes' : iso === ctx.today ? 'Yes, today' : 'Yes, ' + shortDay(iso)]; }).concat([['no', 'No']]);
    return '<div class="enl-intro"><strong id="' + id + '">' + esc(intro.question) + '</strong>' + (intro.hint ? '<span class="en-note">' + esc(intro.hint) + '</span>' : '') +
      '<div class="enl-intro-picks" role="group" aria-labelledby="' + id + '">' + picks.map(function (pick) {
        return '<button type="button" class="en-chip' + (s.introOn === pick[0] ? ' on' : '') + '" data-enl-act="intro" data-i="' + i + '" data-id="' + esc(pick[0]) + '" aria-pressed="' + (s.introOn === pick[0]) + '"' + (at.busy ? ' disabled' : '') + '>' + esc(pick[1]) + '</button>';
      }).join('') + '</div></div>';
  }
  function introHtml(line, s) {
    var intro = line.intro;
    if (!intro) return '';
    return (intro.days.length ? introAskHtml(intro, s) : '') +
      (intro.creditCents ? (intro.now ? minus('Same-day intro credit', intro.creditCents - line.carryCents) : '') : '') +
      (intro.code === 'ask' && intro.days.length ? '' : '<p class="en-note">' + esc(intro.words) + '</p>') +
      (intro.creditCents ? introWhere(line.carryCents, intro) : '');
  }
  /** Where the rest of the credit goes, or who takes it off when the CRM does not charge this payment. */
  function introWhere(carryCents, intro) {
    if (intro.takenBy !== 'crm') return '<p class="en-need">This membership is paid in full up front, so take the ' + money(intro.creditCents) + ' off yourself when you collect it.</p>';
    if (!intro.now) return '<p class="en-need">The first payment is taken at the desk at the full price. The ' + money(intro.creditCents) + ' waits and comes off the first payment charged here.</p>';
    return carryCents ? '<p class="en-note">' + money(carryCents) + ' is left for the next payment.</p>' : '';
  }
  function quoteHtml() {
    var q = at.quote;
    if (!q) return '';
    if (q.error) return '<p class="en-need" role="alert">' + esc(q.error) + '</p>';
    var due = q.dueCents == null ? q.amountCents : q.dueCents;
    return '<div class="en-review"><div class="en-label">What they will pay</div>' + q.lines.map(function (line, i) {
      var s = (at.quotedFor || [])[i] || {};
      return '<div class="en-review-row"><span>' + esc((line.intro && s.firstName ? s.firstName + ' · ' : '') + line.planName) + '</span><span>' + money(line.amountCents) + '</span></div>' + introHtml(line, s) +
        (line.otherCreditCents ? minus('Other credit on the account', line.otherCreditCents) : '') +
        (line.amountCents ? '<p class="en-note">First payment ' + esc(day(q.firstPaymentOn)) + '. Next payment ' + esc(day(line.nextPaymentOn)) + ', then ' + esc(line.pays.split(',')[0].replace(/^a /, 'every ')) + '.</p>' : '');
    }).join('') + '<div class="en-review-row big"><span>First payment</span><span>' + money(due) + '</span></div>' +
      (q.cardCents > due || q.bankCents > due ? '<p class="en-note">With the fee: ' + money(q.cardCents) + ' by card, ' + money(q.bankCents) + ' by bank account.</p>' : '') + '</div>';
  }
  function paintQuote() {
    var host = document.getElementById('enroll-desk-root');
    var box = host && host.querySelector('[data-enl-quote]');
    if (!box) return;
    var on = document.activeElement;
    var held = on && on.getAttribute && on.getAttribute('data-enl-act') === 'intro' ? on : null;
    box.innerHTML = quoteHtml();
    if (held) focusPick(held.getAttribute('data-i'), held.getAttribute('data-id'));
  }
  /** Drawing the box again takes the focus off the answer somebody was on. It goes back to that same one. */
  function focusPick(i, id) {
    var pick = document.querySelector('.enl-intro [data-i="' + i + '"][data-id="' + id + '"]');
    if (pick) pick.focus({ preventScroll: true });
  }

  /** What was already picked on the form stays when the lead does not say otherwise. */
  function fill(from) {
    var was = at.students[0] || {};
    at.guardian = Object.assign({ firstName: '', lastName: '', email: '', phone: '' }, from.guardian);
    at.students = (from.students && from.students.length ? from.students : [{}]).map(function (s) {
      return { firstName: s.firstName, lastName: s.lastName, birthDate: s.birthDate || '', planId: from.planId || '' };
    });
    var kid = at.students[0];
    // Another child's birthday is never carried over.
    if (was.firstName && was.firstName !== kid.firstName) return;
    kid.planId = kid.planId || was.planId || '';
    kid.birthDate = kid.birthDate || was.birthDate || '';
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

  /** One heading per membership, with every way to pay for it under that heading. */
  function optionsHtml(plans, picked, label) {
    var last = null;
    return plans.map(function (p) {
      var head = label || p.group;
      var open = head !== last ? (last === null ? '' : '</optgroup>') + '<optgroup label="' + esc(head) + '">' : '';
      last = head;
      return open + '<option value="' + esc(p.planId) + '"' + (p.planId === picked ? ' selected' : '') + '>' + esc((p.offered ? p.group : p.name) + ', ' + price(p)) + '</option>';
    }).join('') + (last === null ? '' : '</optgroup>');
  }

  function studentHtml(s, i) {
    return '<div class="en-review"><div class="en-label">' + (at.students.length > 1 ? 'Student ' + (i + 1) : 'Student') + '</div>' +
      field('First name', 's' + i + '.firstName', s.firstName) + field('Last name', 's' + i + '.lastName', s.lastName) +
      field('Birthday', 's' + i + '.birthDate', s.birthDate, ' type="date" max="' + ctx.today + '"') +
      '<label class="en-field"><span>Membership</span><select data-enl="s' + i + '.planId"><option value="">' + (at.plans ? 'Pick one' : at.plansFailed ? 'Could not load memberships' : 'Loading…') + '</option>' +
      optionsHtml(at.plans || [], s.planId) + optionsHtml(at.oldPlans || [], s.planId, 'Old prices') + '</select></label>' +
      // The list never has ADP, Tiger Leaders or Legacy (the server leaves them off). Said once, so nobody looks for them here.
      (i === 0 && at.plans && !/^goninja/.test(String(at.schoolId || '')) ? '<p class="en-note">ADP, Tiger Leaders and Legacy are upgrades, so they are not on this list. Start a Standard membership. Then open the student’s profile and upgrade them with Change membership.</p>' : '') +
      (at.students.length > 1 ? '<button type="button" class="en-drop" data-enl-act="student-drop" data-i="' + i + '">Remove this student</button>' : '') + '</div>';
  }

  function memberHtml() {
    var g = at.guardian;
    return waitingHtml() + leadHtml() +
      '<div class="en-label">Parent</div>' + field('First name', 'g.firstName', g.firstName) + field('Last name', 'g.lastName', g.lastName) +
      field('Email', 'g.email', g.email, ' type="email"') + field('Phone', 'g.phone', g.phone, ' type="tel"') +
      '<p class="en-note">If this parent is already on file, the student is added to the same family.</p>' +
      (root.CrmReferrals ? root.CrmReferrals.enrollHtml() : '') + at.students.map(studentHtml).join('') +
      '<div class="en-actions">' + button('student-add', 'Add another child', 'ghost') + (at.canSeeOld ? button('old-prices', at.oldPlans ? 'Hide old prices' : 'Show old prices', 'ghost') : '') + '</div>' +
      (at.plans && !at.plans.length ? '<p class="en-need">Nothing is for sale at this school yet. Add a membership on the Memberships page.</p>' : '') +
      (at.plansFailed ? '<div class="en-actions">' + button('plans-retry', 'Load memberships again', 'ghost') + '</div>' : '') +
      field('First payment date', 'firstPaymentOn', at.firstPaymentOn, ' type="date" min="' + ctx.today + '"') +
      field('Discount % <em>(school lead or admin)</em>', 'discountPercent', at.discountPercent, ' inputmode="numeric" placeholder="0"') +
      '<div data-enl-quote>' + quoteHtml() + '</div>' +
      '<p class="en-note">Nothing is charged when you press Enroll.</p>' + errorHtml() +
      '<div class="en-actions">' + button('enroll', at.busy ? 'Saving…' : 'Enroll', 'primary') + '</div>' +
      (at.leadId ? '<div class="en-actions">' + button('text-link', 'Text the form to the parent', 'ghost') + '</div>' : '');
  }
  function errorHtml() {
    return (at.error ? '<div data-enl-error><p class="en-need" role="alert">' + esc(at.error) + '</p>' + (at.existing ? '<div class="en-actions">' + button('open-existing', 'Open their profile', 'ghost') + '</div>' : '') + '</div>' : '') + (at.note ? '<p class="en-text-note" role="status">' + esc(at.note) + '</p>' : '');
  }
  function trialHtml() {
    var byClass = at.classes === null || at.classes.length > 0;
    var failed = at.classesFailed ? '<p class="en-need" role="alert">The class list did not load.</p><div class="en-actions">' + button('classes-retry', 'Load the classes again', 'ghost') + '</div>' : '';
    if (at.leadId && byClass) {
      return leadHtml() + classField() + field('Note for the teacher <em>(optional)</em>', 'visitNote', at.visitNote, ' maxlength="300"') + errorHtml() + markFirstHtml() + '<div class="en-actions">' + button('book-class', goLabel(), 'primary') + '</div>';
    }
    if (at.leadId) {
      return leadHtml() + failed + field('Trial class date', 'trialOn', at.trialOn, ' type="date" min="' + ctx.today + '"') + errorHtml() +
        '<div class="en-actions">' + button('trial', at.busy ? 'Saving…' : 'Book the trial', 'primary') + '</div>';
    }
    var g = at.guardian;
    var s = at.students[0];
    return leadHtml() + '<div class="en-label">Or add somebody new</div>' +
      field('Student’s first name', 's0.firstName', s.firstName, ' autocomplete="off"') + field('Student’s last name', 's0.lastName', s.lastName, ' autocomplete="off"') +
      (birthOn ? field('Date of birth <em>(optional)</em>', 'birthDate', at.birthDate, ' type="date" max="' + ctx.today + '"')
        : field('Age <em>(optional)</em>', 'age', at.age, ' inputmode="numeric" maxlength="2"')) +
      field('Parent’s first name', 'g.firstName', g.firstName, ' autocomplete="off"') + field('Parent’s last name', 'g.lastName', g.lastName, ' autocomplete="off"') +
      field('Phone', 'g.phone', g.phone, ' type="tel"') + field('Email', 'g.email', g.email, ' type="email"') +
      (byClass ? classField() + field('Note for the teacher <em>(optional)</em>', 'visitNote', at.visitNote, ' maxlength="300"')
        : failed + field('Trial class date <em>(leave blank if they have not picked one)</em>', 'trialOn', at.trialOn, ' type="date" min="' + ctx.today + '"') + '<p class="en-note">Nothing is sent to the family.</p>') + errorHtml() + markFirstHtml() +
      '<div class="en-actions">' + button('new-lead', goLabel(), 'primary') + '</div>';
  }
  function doneHtml() {
    var d = at.done;
    if (d.first) {
      var saved = d.first;
      return '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>' + esc(saved.name + (saved.mark === 'here' ? ' is booked and marked here.' : ' is booked for ' + saved.when + '.')) + '</strong><span class="en-note">' +
        esc(root.CrmFirstClass.toldText(saved.told).trim() || 'Nothing was sent to the family.') + '</span></div></div><div class="en-actions">' + (saved.mark === 'here' ? button('enroll-now', 'Enroll now', 'primary') + button('close', 'Done', 'ghost') : button('close', 'Done', 'primary') + button('again', 'Add another', 'ghost')) + '</div>';
    }
    if (d.lead && !d.trialOn) return '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>' + esc(d.name) + ' is in Leads.</strong></div></div>' + '<div class="en-actions">' + button('close', 'Done', 'primary') + button('again', 'Add another', 'ghost') + '</div>';
    if (d.trialOn) return '<div class="en-done"><div class="en-done-mark">✓</div><div><strong>' + esc(d.name) + ' has a trial on ' + esc(day(d.trialOn)) + '.</strong></div></div>' + '<div class="en-actions">' + button('close', 'Done', 'primary') + '</div>';
    return '<div class="en-done"><div class="en-done-mark">✓</div><div>' + d.members.map(function (m) {
      return '<strong>' + esc(m.name) + ' is enrolled.</strong><span class="en-note">' + esc(m.planName + ', ' + money(m.amountCents) + (m.pays ? ' ' + m.pays : '')) + '</span>';
    }).join('') + '</div></div>' + d.members.map(introDone).join('') +
      (d.existingFamily ? '<p>Added to the family already on file. The contact details on file were kept.</p>' : '') +
      (d.members.every(function (m) { return m.amountCents === 0; }) ? '<p>Nothing to pay with this discount.</p>'
        : d.members.every(function (m) { return (m.dueCents == null ? m.amountCents : m.dueCents) === 0; }) ? '<p>Nothing is due ' + esc(day(d.firstPaymentOn)) + '.' + nextPayments(d) + '</p>'
        : d.billingReady && d.autoBilling ? '<p>First payment: ' + esc(day(d.firstPaymentOn)) + '.' + nextPayments(d) + ' Save a card on the profile before then.</p>'
        : d.billingReady ? '<p class="en-need">First payment due: ' + esc(day(d.firstPaymentOn)) + '. Automatic billing is not on at this school yet, so no card will be charged. ' + (ctx.mayCash === false ? 'Charge a saved card at the register, or ask an owner to take cash or a check.' : 'Take the payment at the desk.') + '</p>'
        : '<p class="en-need">Payments are not set up yet. This membership will not be charged until billing is set up for it.</p>') +
      (d.creditCents && d.members.some(function (m) { return m.amountCents; }) ? '<p>There is ' + esc(money(d.creditCents)) + ' of unused tuition credit on file. It comes off their next payments charged here, so those can be less than the price above.</p>' : '') +
      '<p>Next: open the profile to sign the waiver and save a card.</p>' +
      '<div class="en-actions">' + button('profile', 'Open the profile', 'primary') + button('again', 'Enroll another', 'ghost') + '</div>';
  }

  /** The message was about what the boxes said before. Taken off the page itself, so the box being typed in stays put. */
  function clearError() {
    if (!at.error || at.busy) return;
    at.error = '';
    at.existing = '';
    var node = document.querySelector('#enroll-desk-root [data-enl-error]');
    if (node) node.remove();
  }

  function firstName(m) { return String(m.name).split(' ')[0]; }

  /** What the family pays first, once the student is enrolled. */
  function introDone(m) {
    var intro = m.introCredit;
    if (!intro) return '';
    if (!intro.creditCents) return '<p>' + esc(m.name + '. ' + intro.words) + '</p>';
    if (!intro.now || intro.takenBy !== 'crm') return introWhere(m.carryCents, intro);
    var name = firstName(m);
    return '<p><strong>' + esc(m.dueCents ? 'First payment for ' + name + ': ' + money(m.dueCents) : 'Nothing to pay now for ' + name) + '</strong>. That is ' + money(m.amountCents) + ' less the ' + money(intro.creditCents - m.carryCents) + ' same-day intro credit' +
      (m.otherCreditCents ? ' and ' + money(m.otherCreditCents) + ' of other credit' : '') + '.' + (m.carryCents ? ' ' + money(m.carryCents) + ' is left for the next payment.' : '') + '</p>';
  }
  /** Who sent this family. Looked up again when the lead, the sign-up or the parent on the form changes. */
  var senderTimer = null;
  function sender() {
    if (root.CrmReferrals && at && at.kind === 'member' && !at.done) root.CrmReferrals.enrollFor({ form: at, schoolId: at.schoolId, leadId: at.leadId, requestId: at.requestId, email: at.guardian.email, phone: at.guardian.phone });
  }
  function askSender() { clearTimeout(senderTimer); senderTimer = setTimeout(sender, 500); }
  function render() {
    var host = document.getElementById('enroll-desk-root');
    if (!host || !at) return;
    sender();
    var old = host.querySelector('.en-scroll');
    var top = old ? old.scrollTop : 0;
    host.innerHTML = '<div class="en-overlay"><div class="en-sheet" role="dialog" aria-label="' + (at.kind === 'trial' ? 'Add a lead or trial' : 'Enroll a student') + '"><div class="en-head"><div><h2>' + (at.kind === 'trial' ? 'Add a lead or trial' : 'Enroll a student') + '</h2></div>' +
      '<button type="button" class="en-x" data-enl-act="close" aria-label="Close">×</button></div><div class="en-scroll enl">' + (at.done ? doneHtml() :
      '<div class="en-chips">' + [['member', 'New member'], ['trial', 'Lead or free trial']].map(function (k) {
        return '<button type="button" class="en-chip' + (at.kind === k[0] ? ' on' : '') + '" data-enl-act="kind" data-id="' + k[0] + '">' + k[1] + '</button>';
      }).join('') + '</div>' +
      '<label class="en-field"><span>School</span><select data-enl="schoolId">' + ctx.schools.map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === at.schoolId ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('') + '</select></label>' +
      (at.kind !== 'trial' && at.schoolId === 'goninjaW' && ctx.afterSchool ? '<div class="en-aside"><p>After School has its own form. It counts the spots and works out the price.</p>' + button('after-school', 'Add a student to After School', '') + '</div>' : '') +
      (at.kind === 'trial' ? trialHtml() : memberHtml())) + '</div></div></div>';
    host.querySelector('.en-scroll').scrollTop = at.done ? 0 : top;
    var alert = at.error && host.querySelector('[role=alert]');
    if (alert) alert.scrollIntoView({ block: 'nearest' });
  }

  function onInput(event) {
    var key = event.target.getAttribute('data-enl');
    if (!key || !at) return;
    var value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    var parts = key.split('.');
    if (parts[0] === 'g') at.guardian[parts[1]] = value;
    else if (/^s\d+$/.test(parts[0])) at.students[Number(parts[0].slice(1))][parts[1]] = value;
    else if (key !== 'schoolId') at[key] = value;
    if (key !== 'leadQuery') { at.typed = true; clearError(); }
    if (key === 'age' || key === 'birthDate') paintClasses();
    if (key === 'classId' || key === 'hereNow') { at.markFirst = null; paintClassNote(); }
    if (key === 'leadQuery') findLeads(value);
    // The answer was about the student whose name was here.
    if (/^s\d+\.firstName$/.test(key)) at.students[Number(parts[0].slice(1))].introOn = '';
    if (/\.planId$/.test(key) || key === 'firstPaymentOn' || key === 'discountPercent') askQuote();
    else if (/^s\d+\.(firstName|lastName|birthDate)$/.test(key) || key === 'g.email' || key === 'g.phone') { askIntro(); askSender(); }
  }
  function nextPayments(d) {
    var dates = d.members.filter(function (m) { return m.amountCents > 0 && m.nextPaymentOn; }).map(function (m) { return m.nextPaymentOn; });
    var same = dates.every(function (iso) { return iso === dates[0]; });
    return !dates.length ? '' : same ? ' The next one is ' + esc(day(dates[0])) + '.' : ' Next: ' + d.members.filter(function (m) { return m.amountCents > 0; }).map(function (m) { return esc(m.name + ' ' + day(m.nextPaymentOn)); }).join(', ') + '.';
  }
  function onChange(event) {
    if (event.target.getAttribute('data-enl') !== 'schoolId') return;
    at.schoolId = event.target.value;
    at.students.forEach(function (s) { s.planId = ''; s.introOn = ''; });
    at.leadId = ''; at.requestId = ''; at.requests = []; at.hits = null; at.leadQuery = ''; at.error = ''; at.note = '';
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

  function send(path, options, fallback, done, lost, refused) {
    var mine = at;
    at.busy = true;
    at.existing = '';
    at.error = '';
    at.note = '';
    render();
    ctx.api(path, options).then(function (res) {
      if (at !== mine) return;
      at.busy = false;
      if (res.ok && res.body && !res.body.error && !res.body.disabled) done(res.body);
      // A save with no answer may have gone through. Never say it did not.
      else { at.error = res.offline && lost ? lost : said(res, fallback); if (refused) refused(res); }
      render();
    });
  }
  function pickLead(id) {
    send('/v1/enroll/lead/' + encodeURIComponent(id), {}, 'That lead could not be opened. Try again.', function (body) {
      var moved = body.locationId !== at.schoolId && ctx.schools.some(function (s) { return s.id === body.locationId; });
      if (moved) { at.schoolId = body.locationId; at.requests = []; }
      fill(body);
      at.leadId = body.leadId;
      at.leadName = [body.students[0].firstName, body.students[0].lastName].filter(Boolean).join(' ') || body.guardian.firstName;
      at.hits = null;
      if (!moved) loadClasses();
      if (moved) { at.students.forEach(function (s) { s.planId = ''; }); loadSchool(); }
      else { dropUnlisted(''); askQuote(); }
    });
  }
  function oldPrices() {
    if (at.oldPlans) { at.oldPlans = null; at.students.forEach(function (s) { if (s.planId && !listed(s.planId)) s.planId = ''; }); render(); askQuote(); return; }
    send('/v1/enroll/plans?old=1&locationId=' + encodeURIComponent(at.schoolId), {}, 'The old prices did not load. Try again.', function (body) {
      at.oldPlans = body.oldPlans || [];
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
      }, 'No answer came back, so the text may have gone out. Check their messages before you send it again.');
    });
  }

  function onClick(event) {
    if (event.target.classList.contains('en-overlay')) { askClose(); return; }
    var el = event.target.closest('[data-enl-act]');
    if (!el || !at) return;
    var act = el.getAttribute('data-enl-act');
    var id = el.getAttribute('data-id');
    if (act === 'close') { askClose(); return; }
    if (act === 'after-school' && ctx.afterSchool) { var form = ctx.afterSchool; close(); form(); return; }
    if (at.busy) return;
    if (act === 'kind') { at.kind = id; at.error = ''; render(); askQuote(); return; }
    if (act === 'plans-retry') { loadSchool(); return; }
    if (act === 'open-existing') { var known = at.existing; close(); ctx.reload(); ctx.openProfile(known); return; }
    if (act === 'student-add') { at.students.push({ lastName: at.students[0].lastName, planId: '' }); render(); return; }
    if (act === 'student-drop') { at.students.splice(Number(el.getAttribute('data-i')), 1); render(); askQuote(); return; }
    if (act === 'old-prices') { oldPrices(); return; }
    if (act === 'intro') { at.students[Number(el.getAttribute('data-i'))].introOn = id; at.error = ''; render(); askQuote(true); focusPick(el.getAttribute('data-i'), id); return; }
    if (act === 'lead-clear') { at.leadId = ''; at.leadQuery = ''; at.hits = null; loadClasses(); render(); askIntro(); return; }
    if (act === 'classes-retry') { loadClasses(); render(); return; }
    if (act === 'enroll-now') { var leadNow = at.done.first.leadId; var walkInSchool = at.schoolId; open(ctx, walkInSchool, leadNow); return; }
    if (act === 'book-class') { bookClass(); return; }
    if (act === 'mark-first') {
      send('/v1/first-classes/' + encodeURIComponent(at.markFirst.bookingId) + '/' + id, { method: 'POST', body: { startsAt: at.markFirst.startsAt } }, 'That was not saved. Try again.', function () { at.markFirst = null; at.note = 'Marked. Now book the new class.'; });
      return;
    }
    if (act === 'lead-pick') {
      pickLead(id);
      return;
    }
    if (act === 'use-request') {
      var picked = at.requests.filter(function (r) { return r.id === id; })[0];
      fill(picked);
      at.requestId = picked.id;
      at.leadId = picked.leadId || '';
      at.leadName = picked.students[0].firstName + ' ' + picked.students[0].lastName;
      at.note = '';
      at.askedFor = picked.planName || '';
      dropUnlisted(picked.planName);
      render();
      askQuote();
      return;
    }
    if (act === 'drop-request') {
      if (!root.confirm('Remove this sign-up? The family is not told.')) return;
      send('/v1/enroll/requests/' + encodeURIComponent(id) + '/decline', { method: 'POST', body: {} }, 'That was not removed. Try again.', function () {
        at.requests = at.requests.filter(function (r) { return r.id !== id; });
      }, 'No answer came back, so it may have been removed. Open this form again to check.');
      return;
    }
    if (act === 'text-link') { textLink(); return; }
    if (act === 'trial') {
      if (!at.leadId) return;
      if (!at.trialOn) { at.error = 'Pick the trial date.'; render(); return; }
      send('/v1/enroll/from-lead', { method: 'POST', body: { leadId: at.leadId, path: 'trial', trialOn: at.trialOn } }, 'The trial was not saved. Try again.', function (body) {
        at.done = { trialOn: body.trialOn, name: at.leadName };
        if (ctx.leadSaved) ctx.leadSaved();
      }, 'No answer came back, so the trial may have been saved. Look the lead up before you try again.');
      return;
    }
    if (act === 'new-lead') {
      if (at.classId) { bookClass(); return; }
      send('/v1/enroll/new-lead', { method: 'POST', body: {
        locationId: at.schoolId, guardian: at.guardian, student: { firstName: at.students[0].firstName, lastName: at.students[0].lastName }, age: ageToSend(), birthDate: birthOn ? at.birthDate : '', trialOn: at.trialOn,
      } }, 'The lead was not saved. Try again.', function (body) {
        if (body.persisted !== true) { at.error = 'The lead was not saved. Try again.'; return; }
        at.done = { lead: true, trialOn: body.trialOn, name: body.name };
        if (ctx.leadSaved) ctx.leadSaved();
      }, 'No answer came back, so the lead may have been saved. Look the lead up before you try again.');
      return;
    }
    if (act === 'enroll') {
      // The server saves the price that was on the screen, or nothing. So the price has to be on the screen.
      var priced = at.firstPaymentOn && at.students.every(function (s) { return s.planId; });
      var lines = (at.quote && at.quote.lines) || [];
      if (priced && lines.length !== at.students.length) {
        at.error = at.quote && at.quote.error ? 'Nothing was saved. ' + at.quote.error + ' Check the price below, then press Enroll again.' : 'The price is still being worked out. Check it, then press Enroll.';
        if (at.quote) askQuote();
        render();
        return;
      }
      var open = priced ? lines.map(function (line, i) { return line.intro && line.intro.code === 'ask' && line.intro.days.length ? at.students[i].firstName : ''; }).filter(Boolean) : [];
      if (open.length) { at.error = 'Answer the intro class question for ' + open.join(' and ') + ', then press Enroll.'; render(); return; }
      send('/v1/enroll/household', { method: 'POST', body: {
        locationId: at.schoolId, guardian: at.guardian, firstPaymentOn: at.firstPaymentOn, discountPercent: at.discountPercent,
        students: at.students.map(function (s, i) { return Object.assign({}, s, priced ? { quotedCents: lines[i].amountCents } : {}, priced && lines[i].intro ? { quotedCreditCents: lines[i].intro.creditCents } : {}); }),
        leadId: at.leadId || null, requestId: at.requestId || null, sentBy: root.CrmReferrals ? root.CrmReferrals.enrollPick() : undefined,
      } }, 'Nothing was saved. Try again.', function (body) {
        if (!body.persisted) { at.error = 'Nothing was saved. Try again.'; return; }
        at.done = body;
        ctx.reload();
      }, 'No answer came back, so this may have been saved. Look the student up before you try again.', function (res) {
        at.existing = (res.body && res.body.memberId) || '';
        var code = codeOf(res);
        if (code === 'price_changed') loadSchool(!!at.oldPlans);
        if (code === 'bad_intro_day') dropAnswers();
        if (code === 'intro_credit_changed' || code === 'intro_answer_needed' || code === 'bad_intro_day') askQuote();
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
        ? '<div class="enp-done"><div class="enp-check">✓</div><h1>We got it</h1><p>The school will finish signing up ' + esc(form.child) + ' with you. You are not enrolled yet, and nothing was charged.</p>' + (state.introWords ? '<p>' + esc(state.introWords) + '</p>' : '') + '</div>'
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
        if (res.ok && res.body.persisted) { state.done = true; state.introWords = res.body.introWords || ''; }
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

  root.CrmEnrollLive = { open: open, mountPhone: mountPhone, optionsHtml: optionsHtml };
})(window);
