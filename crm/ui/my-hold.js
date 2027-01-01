/* A family's own hold, and how to cancel. GET /v1/me/holds says who may go on hold and when,
   POST /v1/me/holds/preview says exactly what would change, and POST /v1/me/holds saves it.
   Cancelling a membership is by email only, so this shows the address and nothing else. */
(function (root) {
  var page = null; // the last answer of GET /v1/me/holds
  var state = 'none'; // 'none' | 'loading' | 'ready' | 'error' | 'closed'
  var form = null; // { memberId, startOn, length, returnOn, preview, message, busy }
  var back = null; // { id, memberId, message, busy }: taking a hold back, once more to confirm

  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }) : '';
  }
  function addDays(iso, days) {
    var date = new Date(iso + 'T12:00:00Z');
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? String(node.value || '') : saved;
  }
  function schoolOf(id) { return ((page && page.schools) || []).filter(function (row) { return row.id === id; })[0] || null; }
  function names(list) { return list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]; }
  function longest(rules) { return rules.maxDays % 7 ? rules.maxDays + ' days' : rules.maxDays / 7 + ' weeks'; }

  /** The practice page, so the screens can be looked at without a login. */
  function sample(ctx) {
    var today = ctx.today;
    return {
      readOnly: false, today: today,
      students: [{
        memberId: ctx.who.id, firstName: ctx.who.first, name: ctx.who.first + ' ' + (ctx.who.last || ''), schoolId: 'sample', canHold: true, why: null, message: null,
        earliestStartOn: addDays(today, 7), latestStartOn: addDays(today, 365), together: [], holds: [],
      }],
      schools: [{ id: 'sample', name: 'Sample school', familyHolds: true, rules: { minMonths: 1, maxDays: 70, noticeDays: 7, perYear: 1, cycleDays: 70 }, email: 'school@example.test', cancelNoticeDays: 0, cancelLastDay: addDays(today, 14) }],
    };
  }

  function emailCard(ctx, school, many) {
    var esc = ctx.esc;
    var last = school.cancelLastDay || '';
    var notice = '<p class="meta">You can cancel anytime. Your membership stays active through ' + esc(last ? day(last) : 'the last day you already paid for') + '. If you rejoin later, you\'ll join at the current rate.</p>';
    return '<div class="card"><h3>Cancel a membership' + (many ? ' at ' + esc(school.name) : '') + '</h3>' +
      '<p><strong>No contracts. No strings. Cancel anytime.</strong></p>' +
      (school.email
        ? '<p>To cancel your membership, email us at:</p><div class="fam-hold-email"><strong class="fam-hold-address">' + esc(school.email) + '</strong><button type="button" class="textbtn" data-act="mh-copy" data-id="' + esc(school.id) + '">Copy</button></div>'
        : '<p>To cancel your membership, email us. Ask the front desk for the email address.</p>') + notice +
      '<p class="meta">There is no partial refund. No further bill is taken after that day. 2027 tuition includes all belt tests.</p></div>';
  }

  function holdRow(ctx, student, hold) {
    var esc = ctx.esc;
    var title = hold.state === 'upcoming' ? 'Hold starts ' + day(hold.startOn) : hold.state === 'now' ? 'On hold now' : 'Hold is over';
    var when = hold.returnOn ? (hold.state === 'over' ? 'It ran from ' + day(hold.startOn) + ' to ' + day(hold.lastDay) + '.' : (hold.state === 'upcoming' ? 'Last day on hold ' + day(hold.lastDay) + '. ' : '') + 'First day back ' + day(hold.returnOn) + '.') : 'No return date is set.';
    var others = hold.students.filter(function (row) { return row.memberId !== student.memberId; }).map(function (row) { return row.firstName; });
    var by = hold.placedBy === 'school' ? 'Set up by the school.' : hold.placedBy === 'you' ? '' : 'Placed by ' + (hold.placedByName || 'someone in your family') + '.';
    var pay = hold.state === 'over' || hold.placedBy === 'school' ? '' : hold.payments === 'waiting'
      ? '<p class="note">The school still has to pause your payments and will confirm it with you. Until then a payment may still be taken.</p>' : '';
    var mine = back && back.id === hold.id && back.memberId === student.memberId ? back : null;
    var take = !hold.canWithdraw || page.readOnly ? '' : !mine
      ? '<button type="button" class="big" data-act="mh-back" data-id="' + esc(hold.id) + '" data-member="' + esc(student.memberId) + '">Take this hold back</button>'
      : '<p><strong>Take this hold back?</strong> ' + esc(hold.takeBack) + '</p>' + (mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '') +
        '<div class="fam-hold-actions"><button type="button" class="big primary" data-act="mh-back-yes"' + (mine.busy ? ' disabled' : '') + '>' + (mine.busy ? 'One moment…' : 'Yes, take it back') + '</button>' +
        '<button type="button" class="big" data-act="mh-back-no"' + (mine.busy ? ' disabled' : '') + '>Keep the hold</button></div>';
    return '<div class="fam-hold-row"><strong>' + esc(title) + '</strong><p>' + esc(when) + (others.length ? ' Together with ' + esc(names(others)) + '.' : '') + (by ? ' ' + esc(by) : '') + '</p>' + pay + take + '</div>';
  }

  function list(ctx, rows) { return '<ul class="fam-hold-list">' + rows.map(function (row) { return '<li>' + ctx.esc(row) + '</li>'; }).join('') + '</ul>'; }

  function formHtml(ctx, student, school) {
    var esc = ctx.esc;
    var rules = school.rules;
    var off = form.busy ? ' disabled' : '';
    var alert = form.message ? '<p class="note" role="alert">' + esc(form.message) + '</p>' : '';
    var seen = form.preview;
    if (seen) {
      return '<div class="fam-hold-form"><h4>' + esc(names(seen.students.map(function (row) { return row.firstName; }))) + ' on hold, ' + esc(day(seen.startOn)) + ' to ' + esc(day(seen.lastDay)) + '</h4>' +
        '<p><strong>First day back: ' + esc(day(seen.returnOn)) + '</strong></p>' +
        '<h4>Payments</h4>' + list(ctx, seen.text.payments) + '<h4>What stops</h4>' + list(ctx, seen.text.stops) + '<h4>Good to know</h4>' + list(ctx, seen.text.keeps) + alert +
        '<div class="fam-hold-actions"><button type="button" class="big primary" data-act="mh-save"' + off + '>' + (form.busy ? 'Saving…' : 'Put on hold') + '</button>' +
        '<button type="button" class="big" data-act="mh-edit"' + off + '>Change the dates</button></div></div>';
    }
    var length = form.length;
    var choice = function (value, label) {
      return '<label class="fam-hold-choice"><input type="radio" name="mh-length" data-act="mh-length" data-value="' + value + '"' + (length === value ? ' checked' : '') + off + '><span>' + esc(label) + '</span></label>';
    };
    return '<div class="fam-hold-form"><label>First day on hold<input type="date" id="mh-start" min="' + esc(student.earliestStartOn) + '" max="' + esc(student.latestStartOn) + '" value="' + esc(typed('mh-start', form.startOn)) + '"' + off + '></label>' +
      '<fieldset><legend>How long?</legend>' + (rules.minMonths <= 1 ? choice('month', '1 month') : '') + (rules.cycleDays ? choice('cycle', 'One testing cycle (' + (rules.cycleDays % 7 ? rules.cycleDays + ' days' : rules.cycleDays / 7 + ' weeks') + ')') : '') + choice('date', 'Until a day I pick') + '</fieldset>' +
      (length === 'date' ? '<label>First day back<input type="date" id="mh-return" min="' + esc(student.earliestStartOn) + '" value="' + esc(typed('mh-return', form.returnOn)) + '"' + off + '></label>' : '') + alert +
      '<div class="fam-hold-actions"><button type="button" class="big primary" data-act="mh-next"' + off + '>' + (form.busy ? 'Checking…' : 'See what changes') + '</button><button type="button" class="big" data-act="mh-close"' + off + '>Not now</button></div>' +
      '<p class="meta">Nothing is saved yet.</p></div>';
  }

  function studentCard(ctx, student) {
    var esc = ctx.esc;
    var school = schoolOf(student.schoolId);
    if (!school) return '';
    var rules = school.rules;
    var open = form && form.memberId === student.memberId;
    var has = student.holds.some(function (hold) { return hold.state !== 'over'; });
    // With the button there, the next hold is placed here and not by email.
    var ask = (student.canHold ? 'To come back early or make a hold longer, ' : 'To come back early, make a hold longer, or ask for another one, ') + (school.email ? 'email us at ' + school.email + '.' : 'email the school.');
    var about = (rules.perYear === 1 ? 'One hold' : 'Up to ' + rules.perYear + ' holds') + ' each calendar year, from ' + (rules.minMonths === 1 ? 'one month' : rules.minMonths + ' months') + ' to ' + longest(rules) + '. Ask at least ' + rules.noticeDays + (rules.noticeDays === 1 ? ' day' : ' days') + ' ahead.';
    return '<div class="card fam-hold-card"><h3>' + esc(student.firstName) + '’s membership</h3>' +
      student.holds.map(function (hold) { return holdRow(ctx, student, hold); }).join('') +
      (open ? formHtml(ctx, student, school)
        : (school.familyHolds && student.canHold ? '<p class="meta">' + esc(about) + '</p>' : '') +
          (student.message ? '<p>' + esc(student.message) + '</p>' : '') +
          (student.together.length && student.canHold ? '<p class="meta">' + esc(names(student.together)) + (student.together.length === 1 ? ' shares' : ' share') + ' this membership and would go on hold too.</p>' : '') +
          (student.canHold && !page.readOnly ? '<button type="button" class="big primary" data-act="mh-open" data-member="' + esc(student.memberId) + '">Put membership on hold</button>' : '') +
          (student.canHold && page.readOnly ? '<p class="meta">The parent can put this membership on hold here. This view only reads.</p>' : '')) +
      (has ? '<p class="meta">' + esc(ask) + '</p>' : '') + '</div>';
  }

  function html(ctx) {
    if (!ctx.live && (!page || page.sampleFor !== ctx.who.id)) { page = sample(ctx); page.sampleFor = ctx.who.id; state = 'ready'; form = null; back = null; }
    var head = '<h2>Hold or cancel</h2>';
    if (state === 'closed') return '';
    // Go Ninja has no holds, so nothing about them is missing.
    if (/^goninja/i.test(ctx.who.school || '') && (!ctx.live || (state === 'error' && !page))) return '';
    if (state === 'error' && !page) return head + '<div class="card"><p>This did not load.</p><button type="button" class="big" data-act="mh-retry">Try again</button></div>';
    if (!page) return '';
    // On the live page the person at the top may be a practice one, so then every student is shown.
    var mine = page.students.filter(function (row) { return row.memberId === ctx.who.id; });
    var shown = mine.length ? mine : page.students;
    // A school that has turned this off and saved no address has nothing to say here yet.
    shown = shown.filter(function (row) { var school = schoolOf(row.schoolId); return row.holds.length || !school || school.familyHolds || school.email; });
    var schools = page.schools.filter(function (row) { return (row.familyHolds || row.email) && shown.some(function (student) { return student.schoolId === row.id; }); });
    if (!shown.length) return '';
    return head + shown.map(function (row) { return studentCard(ctx, row); }).join('') +
      schools.map(function (row) { return emailCard(ctx, row, schools.length > 1); }).join('');
  }

  function said(res, otherwise) { return (res && res.body && res.body.error && res.body.error.message) || otherwise; }

  function load(ctx) {
    if (!ctx.live) { page = null; state = 'none'; return; }
    if (page && page.sampleFor) page = null;
    state = 'loading';
    ctx.api('/v1/me/holds').then(function (res) {
      if (res && res.ok && res.body && Array.isArray(res.body.students)) { page = res.body; state = 'ready'; }
      else if (res && res.status === 403) { page = null; state = 'closed'; }
      else state = 'error';
      ctx.render();
    });
  }

  function request() {
    var body = { memberId: form.memberId, startOn: form.startOn, length: form.length };
    if (form.length === 'date') body.returnOn = form.returnOn;
    return body;
  }

  /** The practice page answers for itself and says so. Nothing leaves the device. */
  function practice(ctx, path) {
    if (path === '/v1/me/holds/preview') {
      var last = form.length === 'month' ? addDays(form.startOn, 30) : form.length === 'cycle' ? addDays(form.startOn, 69) : addDays(form.returnOn || form.startOn, -1);
      return { ok: true, status: 200, body: { preview: {
        startOn: form.startOn, lastDay: last, returnOn: addDays(last, 1), students: [{ memberId: ctx.who.id, firstName: ctx.who.first }],
        text: {
          payments: ['This is practice, so no real payment is shown here.'],
          stops: [ctx.who.first + ' cannot book classes, train, or test from ' + day(form.startOn) + ' through ' + day(last) + '.'],
          keeps: [ctx.who.first + ' can come back to class on ' + day(addDays(last, 1)) + '. You do not have to do anything.', 'Anything you already owe is still due.'],
        },
      } } };
    }
    return { ok: false, status: 409, body: { error: { message: 'This is practice. Nothing was saved.' } } };
  }

  function send(ctx, path, body) {
    return ctx.live ? ctx.api(path, { method: 'POST', body: body }) : Promise.resolve(practice(ctx, path));
  }

  function ask(ctx, saving) {
    var mine = form;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    send(ctx, '/v1/me/holds' + (saving ? '' : '/preview'), request()).then(function (res) {
      if (form !== mine) return;
      mine.busy = false;
      if (res && res.ok && res.body) {
        if (!saving) mine.preview = res.body.preview;
        else { form = null; page = res.body; ctx.toast('ok', res.body.message); return; }
      } else {
        mine.message = said(res, saving ? 'No answer came back, so we cannot tell if it was saved. Look at this page again before you try once more.' : 'No answer came back. Please try again.');
        // Something changed since the preview, so the dates are asked again.
        if (saving && res && res.status === 409 && ctx.live) mine.preview = null;
        if (saving && (!res || !res.status || res.status >= 500)) load(ctx);
      }
      ctx.render();
    });
  }

  function takeBack(ctx) {
    var mine = back;
    mine.busy = true;
    mine.message = '';
    ctx.render();
    send(ctx, '/v1/me/holds/' + encodeURIComponent(mine.id) + '/withdraw', {}).then(function (res) {
      if (back !== mine) return;
      mine.busy = false;
      if (res && res.ok && res.body) { back = null; page = res.body; ctx.toast('ok', res.body.message); return; }
      mine.message = said(res, 'No answer came back. Look at this page again before you try once more.');
      ctx.render();
    });
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'mh-') return false;
    if (act === 'mh-copy') {
      var school = schoolOf(el.getAttribute('data-id'));
      var clip = root.navigator && root.navigator.clipboard;
      if (!school || !school.email) return true;
      if (!clip || !clip.writeText) { ctx.toast('bad', 'Copy is not available here. Select the address instead.'); return true; }
      clip.writeText(school.email).then(function () { ctx.toast('ok', 'Copied ' + school.email + '.'); }, function () { ctx.toast('bad', 'Copy did not work. Select the address instead.'); });
      return true;
    }
    if (act === 'mh-retry') { load(ctx); ctx.render(); return true; }
    if (!page || page.readOnly || (form && form.busy) || (back && back.busy)) return true;
    if (form && !form.preview) { form.startOn = typed('mh-start', form.startOn); form.returnOn = typed('mh-return', form.returnOn); }
    if (act === 'mh-open') {
      var id = el.getAttribute('data-member');
      var student = page.students.filter(function (row) { return row.memberId === id; })[0];
      var rules = student && (schoolOf(student.schoolId) || {}).rules;
      if (!student || !student.canHold || !rules) return true;
      back = null;
      form = { memberId: id, startOn: student.earliestStartOn, length: rules.minMonths <= 1 ? 'month' : rules.cycleDays ? 'cycle' : 'date', returnOn: '', preview: null, message: '', busy: false };
    } else if (act === 'mh-close') form = null;
    else if (act === 'mh-length' && form) form.length = el.getAttribute('data-value');
    else if (act === 'mh-edit' && form) { form.preview = null; form.message = ''; }
    else if (act === 'mh-next' && form) {
      form.message = !form.startOn ? 'Pick the first day on hold.' : form.length === 'date' && !form.returnOn ? 'Pick the first day back.' : '';
      if (!form.message) { ask(ctx, false); return true; }
    } else if (act === 'mh-save' && form && form.preview) { ask(ctx, true); return true; }
    else if (act === 'mh-back') { form = null; back = { id: el.getAttribute('data-id'), memberId: el.getAttribute('data-member'), message: '', busy: false }; }
    else if (act === 'mh-back-no') back = null;
    else if (act === 'mh-back-yes' && back) { takeBack(ctx); return true; }
    ctx.render();
    return true;
  }

  root.CrmMyHold = { html: html, load: load, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
