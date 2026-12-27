/* Holds that families placed online, for staff: on the student's profile, in the pipeline's
   On Hold list, and what still has to be done in GymDesk. GET /v1/family-holds.
   Changing a hold moves the next payment. Nothing here charges or sends a message. */
(function (root) {
  var byMember = {}; // memberId: { holds, error }
  var list = null; // { holds, error, scope }
  var edit = null; // { id, what: 'date' | 'cancel', message, busy }
  var busyId = '';

  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function dayOf(at) { return at ? new Date(at).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
  function waiting(hold) { return !!hold.gymdesk && !hold.gymdesk.doneAt; }

  function gymdeskHtml(ctx, hold) {
    var esc = ctx.esc;
    if (!hold.gymdesk) return '';
    var off = busyId === hold.id ? ' disabled' : '';
    var freeze = hold.gymdesk.task === 'freeze';
    var dates = day(hold.startOn) + (hold.lastDay ? ' to ' + day(hold.lastDay) : ', with no return date');
    if (!waiting(hold)) {
      return '<p class="meta">' + (freeze ? 'Frozen' : 'Freeze removed') + ' in GymDesk. Ticked by ' + esc(hold.gymdesk.doneBy) + ', ' + esc(dayOf(hold.gymdesk.doneAt)) + '. <button type="button" class="textbtn" data-act="fh-undo" data-task="' + esc(hold.gymdesk.task) + '" data-id="' + esc(hold.id) + '"' + off + '>Not done after all</button></p>';
    }
    var keep = hold.gymdesk.keep;
    var title = !freeze ? 'Take the freeze off in GymDesk'
      : !hold.gymdesk.frozenBefore ? 'Also freeze this student in GymDesk'
        : hold.lastDay ? 'Change the freeze in GymDesk to end ' + day(hold.lastDay) : 'Change the freeze in GymDesk to have no end date';
    var text = !freeze ? 'This hold was ' + (hold.canceledBySchool ? 'canceled' : 'taken back') + '. If you already froze this student in GymDesk for ' + dates + ', take that freeze off there.' +
        (keep ? ' Keep the freeze for ' + day(keep.startOn) + (keep.lastDay ? ' to ' + day(keep.lastDay) : '') + '.' : '')
      : hold.gymdesk.frozenBefore ? 'The dates changed after this student was frozen there. Then tell the family the new dates.'
        : 'GymDesk may still collect this tuition. Use the same dates there, then tell the family their payments are paused.';
    if (freeze && hold.gymdesk.earlier) text += ' An earlier hold was taken back. Keep only the freeze for ' + dates + '.';
    return '<div class="note"><strong>' + esc(title) + '</strong><p>' + esc(text) +
      '</p><button type="button" class="big" data-act="fh-done" data-task="' + esc(hold.gymdesk.task) + '" data-id="' + esc(hold.id) + '"' + off + '>' + (off ? 'Saving…' : 'Done in GymDesk') + '</button></div>';
  }

  function changeHtml(ctx, hold) {
    var esc = ctx.esc;
    if (hold.state !== 'upcoming' && hold.state !== 'now') return '';
    var mine = edit && edit.id === hold.id ? edit : null;
    var off = mine && mine.busy ? ' disabled' : '';
    if (!mine) {
      return '<div class="fam-hold-actions"><button type="button" class="big" data-act="fh-date" data-id="' + esc(hold.id) + '">Change the return date</button>' +
        (hold.state === 'upcoming' ? '<button type="button" class="big" data-act="fh-cancel" data-id="' + esc(hold.id) + '">Cancel this hold</button>' : '') + '</div>';
    }
    var alert = mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '';
    var keep = '<button type="button" class="big" data-act="fh-close"' + off + '>Leave it</button></div>';
    if (mine.what === 'cancel') {
      return '<p><strong>Cancel this hold?</strong> ' +
        (hold.gymdesk ? 'Take the freeze off in GymDesk too, if it is on.' : 'Payments go back to their old dates.') + ' Classes that were canceled are not booked again. The family is not told automatically.</p>' + alert +
        '<div class="fam-hold-actions"><button type="button" class="big primary" data-act="fh-save" data-id="' + esc(hold.id) + '"' + off + '>' + (mine.busy ? 'Saving…' : 'Yes, cancel the hold') + '</button>' + keep;
    }
    return '<label>First day back<input type="date" id="fh-return" value="' + esc(document.getElementById('fh-return') ? document.getElementById('fh-return').value : hold.returnOn || '') + '"' + off + '></label>' +
      '<p class="meta">' + (hold.gymdesk ? 'Change the dates in GymDesk too. The payment there does not move by itself.' : 'The next payment moves with it.') + ' The family limits do not apply to staff. The family is not told automatically.</p>' + alert +
      '<div class="fam-hold-actions"><button type="button" class="big primary" data-act="fh-save" data-id="' + esc(hold.id) + '"' + off + '>' + (mine.busy ? 'Saving…' : 'Save the new date') + '</button>' + keep;
  }

  var STATE = { upcoming: 'Coming up', now: 'On hold now', over: 'Over', withdrawn: 'Taken back' };

  function card(ctx, hold, named) {
    var esc = ctx.esc;
    var names = hold.students.map(function (row) { return row.name; }).join(', ');
    var gone = hold.state === 'withdrawn';
    var by = gone && hold.withdrawnAt ? (hold.canceledBySchool ? ' Canceled by ' : ' Taken back by ') + hold.withdrawnBy + ' on ' + dayOf(hold.withdrawnAt) + '.' : '';
    return '<div class="card family-hold"><div class="split"><strong>' + esc(named ? names : 'Placed online by the family') + '</strong><span class="badge">' + esc(gone && hold.canceledBySchool ? 'Canceled' : STATE[hold.state] || hold.state) + '</span></div>' +
      '<p>' + esc(gone ? 'It was set for ' + day(hold.startOn) + ' to ' + day(hold.lastDay) + '.' : day(hold.startOn) + ' to ' + (hold.lastDay ? day(hold.lastDay) + '. First day back ' + day(hold.returnOn) + '.' : 'no return date.')) + (hold.changedByStaff ? ' Staff changed the dates.' : '') + '</p>' +
      '<p class="meta">Placed by ' + esc(hold.placedBy) + (hold.placedBy === hold.placedByEmail ? '' : ' (' + esc(hold.placedByEmail) + ')') + ', ' + esc(dayOf(hold.placedAt)) + (named ? ' · ' + esc(hold.schoolName) : hold.students.length > 1 ? '. Covers ' + esc(names) : '') + '.' + esc(by) + '</p>' +
      gymdeskHtml(ctx, hold) +
      (named ? '<button type="button" class="big" data-act="open" data-id="' + esc(hold.memberId) + '">Open profile</button>' : changeHtml(ctx, hold)) + '</div>';
  }

  /** On the profile. Nothing at all when the family never placed one. */
  function profileHtml(ctx, memberId) {
    var got = byMember[memberId];
    if (!got) return '';
    if (got.error) return '<h2>Family holds</h2><p class="note">' + ctx.esc(got.error) + '</p>';
    if (!got.holds.length) return '';
    var now = got.holds.filter(function (row) { return row.state === 'upcoming' || row.state === 'now' || waiting(row); });
    var past = got.holds.filter(function (row) { return now.indexOf(row) < 0; });
    return '<h2>Family holds</h2>' + now.map(function (row) { return card(ctx, row, false); }).join('') +
      (past.length ? '<details class="up-past"><summary>Earlier family holds (' + past.length + ')</summary>' + past.map(function (row) { return card(ctx, row, false); }).join('') + '</details>' : '');
  }

  /** In the pipeline: a reminder on every stage while GymDesk needs something, and the full list under On Hold. */
  function listHtml(ctx, bucket) {
    if (!list) return '';
    if (list.error) return bucket === 'hold' ? '<p class="note">' + ctx.esc(list.error) + '</p>' : '';
    var open = list.holds.filter(waiting).length;
    if (bucket !== 'hold') {
      return open ? '<div class="note">' + open + (open === 1 ? ' family hold still needs' : ' family holds still need') + ' a change in GymDesk. <button type="button" class="textbtn" data-act="pipe-bucket" data-bucket="hold">Show ' + (open === 1 ? 'it' : 'them') + '</button></div>' : '';
    }
    if (!list.holds.length) return '';
    return '<h2>Placed online by families</h2>' + list.holds.map(function (row) { return card(ctx, row, true); }).join('') + '<h2>Everyone on hold today</h2>';
  }

  /** A login that may not see these gets nothing, not an error. */
  function read(res) { return res && res.status === 403 ? { holds: [], error: '' } : res && res.ok && res.body && Array.isArray(res.body.holds) ? { holds: res.body.holds, error: '' } : { holds: [], error: 'The family holds did not load.' }; }

  function load(ctx, memberId) {
    ctx.api('/v1/family-holds?memberId=' + encodeURIComponent(memberId)).then(function (res) { byMember[memberId] = read(res); ctx.render(); });
  }
  function loadList(ctx) {
    var scope = ctx.schoolId();
    ctx.api('/v1/family-holds' + (scope === 'all' ? '' : '?locationId=' + encodeURIComponent(scope))).then(function (res) { if (scope !== ctx.schoolId()) return; list = read(res); ctx.render(); });
  }

  function put(hold) {
    Object.keys(byMember).forEach(function (id) { byMember[id].holds = byMember[id].holds.map(function (row) { return row.id === hold.id ? hold : row; }); });
    if (list) list.holds = list.holds.map(function (row) { return row.id === hold.id ? hold : row; });
  }

  function send(ctx, id, path, body, done, failed) {
    busyId = id;
    ctx.render();
    ctx.api('/v1/family-holds/' + encodeURIComponent(id) + '/' + path, { method: 'POST', body: body }).then(function (res) {
      busyId = '';
      if (res && res.ok && res.body && res.body.hold) { put(res.body.hold); done(res.body); }
      else failed((res && res.body && res.body.error && res.body.error.message) || 'No answer came back. Open the page again to see what was saved.');
      ctx.render();
    });
  }

  function handle(act, el, ctx, memberId) {
    if (act.slice(0, 3) !== 'fh-') return false;
    var id = el.getAttribute('data-id');
    if (busyId) return true;
    if (act === 'fh-done' || act === 'fh-undo') {
      // The task as this screen shows it. The family may have taken the hold back since.
      send(ctx, id, 'gymdesk', { done: act === 'fh-done', task: el.getAttribute('data-task') }, function () { ctx.toast('ok', act === 'fh-done' ? 'Marked done in GymDesk.' : 'Back on the list.'); }, function (message) {
        ctx.toast('bad', message);
        if (memberId) load(ctx, memberId);
        if (list) loadList(ctx);
      });
      return true;
    }
    if (act === 'fh-date' || act === 'fh-cancel') edit = { id: id, what: act === 'fh-date' ? 'date' : 'cancel', message: '', busy: false };
    else if (act === 'fh-close') edit = null;
    else if (act === 'fh-save' && edit && edit.id === id) {
      var mine = edit;
      var node = document.getElementById('fh-return');
      var returnOn = node ? String(node.value || '') : '';
      if (mine.what === 'date' && !returnOn) mine.message = 'Pick the first day back.';
      else {
        mine.busy = true;
        mine.message = '';
        send(ctx, id, 'change', mine.what === 'cancel' ? { cancel: true } : { returnOn: returnOn }, function (body) {
          edit = null;
          ctx.toast('ok', (mine.what === 'cancel' ? 'The hold is canceled.' : 'The new date is saved.') + ' Nothing was charged.' + (body.note ? ' ' + body.note : ''));
          if (ctx.memberChanged && memberId) ctx.memberChanged(memberId);
        }, function (message) { mine.busy = false; mine.message = message; });
        return true;
      }
    }
    ctx.render();
    return true;
  }

  /** True when the list under this one is a second list, so an empty one has to say what it is empty of. */
  function listed() { return !!list && !list.error && list.holds.length > 0; }

  root.CrmFamilyHolds = { listed: listed, profileHtml: profileHtml, listHtml: listHtml, load: load, loadList: loadList, handle: handle };
})(typeof globalThis !== 'undefined' ? globalThis : window);
