/* The Membership card on a live profile, and moving someone to another price or school. The server
 * works out the new price first and staff confirm it. It counts as changed only when the server says so. */
(function (root) {
  'use strict';

  var form = null; // { memberId, row, step, school, planId, on, price, reason, lists, preview, ticks, asked, problem, busy }
  var drop = null; // Canceling a change that waits: { memberId, row, busy, problem }
  var STATUS = { hold: 'On hold', past_due: 'Payment overdue', pending_cancel: 'Cancels soon' };

  function day(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
  function centsOf(text) {
    var typed = String(text || '').trim();
    if (!/^\$?\s*(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(typed)) return null;
    return Math.round(Number(typed.replace(/[$,\s]/g, '')) * 100);
  }
  function said(res, fallback) { return (res.body && res.body.error && res.body.error.message) || fallback; }
  /** 'every 4 weeks, paid up front' is said as 'every 4 weeks' next to a price. */
  function rhythm(pays) { return String(pays || '').split(',')[0].trim(); }
  function priced(ctx, cents, pays) { return ctx.money(cents) + (rhythm(pays) ? ' ' + rhythm(pays) : ''); }
  function listed(names) { return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]; }
  function namesOf(value) { return (Array.isArray(value) ? value : String(value || '').split(',')).map(function (name) { return String(name).trim(); }).filter(Boolean); }
  /** The day typed for the change. Empty when it can be sent. */
  function dayProblem(on, today) {
    if (!on) return 'Pick the day it starts.';
    var parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(on);
    var real = parts ? new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))) : null;
    if (!real || isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== on) return 'That day does not exist. Pick the day it starts.';
    return on < today ? 'That day has passed. Pick today or a later day.' : '';
  }
  /** A tick box in the confirm step. The label sits beside the box, big enough for a finger. */
  function tick(ctx, key, id, label) {
    var on = key === 'end' ? form.ticks.end[id] === true : form.ticks[key] === true;
    return '<label style="flex-direction:row;align-items:center;gap:10px;min-height:44px;font-size:inherit;color:inherit;font-weight:650">' +
      '<input type="checkbox" style="width:24px;height:24px;min-height:24px;flex:none" data-act="pc-field" data-key="' + key + '"' + (id ? ' data-id="' + ctx.esc(id) + '"' : '') +
      (on ? ' checked' : '') + (form.busy ? ' disabled' : '') + '> <span>' + ctx.esc(label) + '</span></label>';
  }

  function pull(ctx, old) {
    var mine = form;
    var lists = mine.lists = { school: mine.school, plans: null, old: null, canSeeOld: false, failed: false };
    ctx.api('/v1/enroll/plans?locationId=' + encodeURIComponent(mine.school) + (old ? '&old=1' : '')).then(function (res) {
      if (form !== mine || mine.lists !== lists) return;
      if (res.ok && res.body && res.body.plans) { lists.plans = res.body.plans; lists.old = res.body.oldPlans || null; lists.canSeeOld = res.body.canSeeOld === true; }
      else lists.failed = true;
      ctx.render();
    });
  }

  function button(act, label, cls, extra) {
    return '<button type="button" class="' + cls + '" data-act="' + act + '"' + (extra || '') + ((form && form.busy) || (drop && drop.busy) ? ' disabled' : '') + '>' + label + '</button>';
  }

  function rowHtml(ctx, row) {
    var esc = ctx.esc;
    var open = button('pc-open', 'Change membership', 'big', ' data-id="' + esc(row.id) + '" aria-label="Change ' + esc(row.planName || 'membership') + '"');
    return '<div class="split"><div><strong>' + esc(row.planName || 'Membership') + '</strong>' +
      '<span class="meta">' + esc([ctx.schoolName(row.locationId), STATUS[row.status], row.withNames ? 'shared with ' + row.withNames : ''].filter(Boolean).join(' · ')) + '</span></div></div>' +
      (row.changeOn ? '<p class="meta">Changes to ' + esc(row.changeTo) + ' on ' + esc(day(row.changeOn)) + '.' +
        (row.changeCents == null ? '' : ' The price will be ' + esc(priced(ctx, row.changeCents, row.changePays)) + '.') +
        (row.changeEnds ? ' ' + esc(listed(namesOf(row.changeEnds))) + (namesOf(row.changeEnds).length > 1 ? ' end' : ' ends') + ' that day.' : '') +
        (row.changeBy ? ' Saved by ' + esc(row.changeBy) + '.' : '') + '</p>' : '') +
      (drop && drop.row.id === row.id ? dropHtml(ctx) : !row.canChange ? '' : !(row.changeOn && row.changeId) ? open
        : '<div class="pipe-actions">' + open + button('pc-drop', 'Cancel this change', 'big', ' data-id="' + esc(row.id) + '"') + '</div>');
  }

  /** Asked once, in the page, before a waiting change is canceled. */
  function dropHtml(ctx) {
    var esc = ctx.esc;
    var row = drop.row;
    return '<p class="note" role="alert">Cancel the change to ' + esc(row.changeTo) + ' on ' + esc(day(row.changeOn)) + '? The membership and the price stay as they are now.' +
      (row.changeEnds ? ' ' + esc(listed(namesOf(row.changeEnds))) + (namesOf(row.changeEnds).length > 1 ? ' do not end.' : ' does not end.') : '') + ' Nothing is charged.</p>' +
      (drop.problem ? '<p class="note" role="alert">' + esc(drop.problem) + '</p>' : '') +
      '<div class="pipe-actions">' + button('pc-drop-yes', drop.busy ? 'Canceling…' : 'Yes, cancel the change', 'big primary') + button('pc-drop-no', 'Keep the change', 'big') + '</div>';
  }

  function formHtml(ctx, desk) {
    var esc = ctx.esc;
    var lists = form.lists;
    var options = root.CrmEnrollLive.optionsHtml;
    var field = function (key, label, value, attrs) { return '<label>' + label + '<input id="pc-' + key + '" data-act="pc-field" data-key="' + key + '" value="' + esc(value) + '"' + (attrs || '') + '></label>'; };
    return '<div class="life-form card"><strong>Change ' + esc(form.row.planName || 'membership') + '</strong>' +
      '<label>School<select id="pc-school" data-act="pc-field" data-key="school">' + ctx.schools.map(function (s) {
        return '<option value="' + esc(s.id) + '"' + (s.id === form.school ? ' selected' : '') + '>' + esc(s.name) + '</option>';
      }).join('') + '</select></label>' +
      '<label>New membership<select id="pc-planId" data-act="pc-field" data-key="planId"><option value="">' + (lists.plans ? 'Pick one' : lists.failed ? 'Could not load memberships' : 'Loading…') + '</option>' +
      options(lists.plans || [], form.planId) + options(lists.old || [], form.planId, 'Old prices') + '</select></label>' +
      (lists.failed ? button('pc-lists', 'Load memberships again', 'big') : lists.canSeeOld && !lists.old ? button('pc-lists', 'Show old prices', 'big', ' data-old="1"') : '') +
      field('on', 'Starts on', form.on, ' type="date" min="' + esc(ctx.today) + '"') +
      '<p class="meta">The membership and the price both change on this day.</p>' +
      (desk.canSetPrice ? field('price', 'Agreed price, in dollars' + (form.asked ? '' : ' (optional)'), form.price, ' inputmode="decimal" autocomplete="off" placeholder="List price"') : '') +
      field('reason', 'Why? (optional)', form.reason, ' maxlength="300" autocomplete="off"') +
      problemHtml(ctx) + '<div class="pipe-actions">' + button('pc-next', form.busy ? 'Checking…' : 'Next', 'big primary') + button('pc-close', 'Cancel', 'big') + '</div></div>';
  }
  function problemHtml(ctx) { return form.problem ? '<p class="note" role="alert">' + ctx.esc(form.problem) + '</p>' : ''; }

  /** A change already saved for a later day. The new one takes its place only after a tick. */
  function waitingHtml(ctx, was) {
    var esc = ctx.esc;
    var ends = (was.alsoEnd || []).map(function (row) { return row.planName; }).filter(Boolean);
    return '<p class="note">A change to ' + esc(was.planName) + (was.amountCents == null ? '' : ' at ' + esc(priced(ctx, was.amountCents, was.pays))) + ' is already saved for ' + esc(day(was.effectiveOn)) +
      (was.savedBy ? ', by ' + esc(was.savedBy) : '') + '.' + (ends.length ? ' It also ends ' + esc(listed(ends)) + '.' : '') + ' This new change takes its place.</p>' +
      tick(ctx, 'replace', '', 'Yes, replace the change saved for ' + day(was.effectiveOn) + '.');
  }

  /** More than one student on this membership: every one is named, and staff say yes to all of them. */
  function sharedHtml(ctx, next) {
    var names = (next.students || []).map(function (row) { return row.name; }).filter(Boolean);
    return '<p class="note">' + ctx.esc(listed(names)) + ' share this membership and its one bill. This change is for all of them.</p>' +
      tick(ctx, 'shared', '', 'Yes, change it for ' + listed(names) + '.');
  }

  /** The student's other memberships and their bills. Nothing ends unless a box is ticked. */
  function othersHtml(ctx, next) {
    var esc = ctx.esc;
    var rows = next.otherMemberships || [];
    if (!rows.length) return '';
    var when = next.waiting ? 'on ' + day(next.effectiveOn) : 'today';
    var many = rows.length > 1;
    return '<p class="note"><strong>They have ' + (many ? 'other memberships' : 'another membership') + ' too.</strong> ' +
      (many ? 'This change does not touch them. Their bills keep running' : 'This change does not touch it. Its bill keeps running') +
      (rows.some(function (row) { return row.canEnd && !row.endsOn; }) ? (many ? ' unless you tick a box to end one.' : ' unless you tick the box to end it.') : '.') + '</p>' +
      rows.map(function (row) {
        var names = namesOf(row.studentNames);
        var facts = [row.amountCents == null ? '' : priced(ctx, row.amountCents, row.pays), row.nextBillOn ? 'next payment ' + day(row.nextBillOn) : '',
          ctx.schoolName(row.locationId), STATUS[row.status], names.length ? 'for ' + listed(names) : '', row.endsOn ? 'last day ' + day(row.endsOn) : ''].filter(Boolean).join(' · ');
        return '<div class="split"><div><strong>' + esc(row.planName || 'Membership') + '</strong><span class="meta">' + esc(facts) + '</span></div></div>' +
          (row.canEnd && !row.endsOn ? tick(ctx, 'end', row.membershipId, 'Also end ' + (row.planName || 'this membership') + ' ' + when + '. Its bill stops.') : '');
      }).join('');
  }

  function confirmHtml(ctx) {
    var esc = ctx.esc;
    var next = form.preview;
    var price = priced(ctx, next.amountCents, next.pays);
    var was = rhythm(next.nowPays);
    var from = next.fromPlanName || form.row.planName;
    return '<div class="life-form card"><strong>Change to ' + esc(next.planName) + '?</strong>' +
      '<p>' + (next.nowCents == null ? '' : 'They pay ' + esc(priced(ctx, next.nowCents, next.nowPays)) + ' now. ') +
      (next.waiting && next.nowCents != null && next.paysOnChangeDayCents != null && next.paysOnChangeDayCents !== next.nowCents ? 'By ' + esc(day(next.effectiveOn)) + ' they pay ' + esc(priced(ctx, next.paysOnChangeDayCents, next.nowPays)) + '. ' : '') +
      'The new price is <strong>' + esc(price) + '</strong>.' +
      (next.agreedPrice ? ' This is the agreed price that was typed in.' : '') + '</p>' +
      (was && rhythm(next.pays) && was !== rhythm(next.pays) ? '<p class="note">The bill changes from ' + esc(was) + ' to ' + esc(rhythm(next.pays)) + '.</p>' : '') +
      '<p class="meta">' + (next.waiting ? 'The membership and the price both change on ' + esc(day(next.effectiveOn)) + '. Until then they stay on ' + esc(from || 'the membership they have') + ' and are billed as they are now.' : 'The membership and the price both change today.') +
      (next.nextBillOn ? ' Their next payment is still ' + esc(day(next.nextBillOn)) + '.' : '') + ' Nothing is charged by this change.</p>' +
      (next.movesSchool ? '<p class="note">This moves the student and the bill from ' + esc(ctx.schoolName(next.fromLocationId)) + ' to ' + esc(ctx.schoolName(next.toLocationId)) + '.</p>' : '') +
      (next.cancelsLater ? '<p class="note">The change to ' + esc(ctx.money(next.cancelsLater.cents)) + ' on ' + esc(day(next.cancelsLater.on)) + ' is canceled.</p>' : '') +
      (next.waitingChange ? waitingHtml(ctx, next.waitingChange) : '') +
      (next.shared ? sharedHtml(ctx, next) : next.shared === undefined && form.row.withNames ? '<p class="note">This also changes it for ' + esc(form.row.withNames) + '.</p>' : '') +
      othersHtml(ctx, next) +
      (form.row.split ? '<p class="note">This bill is split between two parents. A share that is more than a parent agreed to is not charged. If the price goes up or the rhythm changes, both parents must agree before that bill.</p>' : '') +
      (next.gymdeskCollects ? '<p class="note">The CRM does not collect the next payment yet. Ask an owner to check this bill before the change.</p>' : '') +
      problemHtml(ctx) + '<div class="pipe-actions">' + button('pc-save', form.busy ? 'Saving…' : 'Yes, change it', 'big primary') + button('pc-back', 'Back', 'big') + '</div></div>';
  }

  function html(ctx, who, desk) {
    if (!desk) return '<p class="quiet">Loading the membership.</p>';
    var rows = desk.memberships || [];
    if (form && form.memberId !== who.id) form = null;
    if (drop && (drop.memberId !== who.id || !rows.some(function (row) { return row.id === drop.row.id && row.changeId === drop.row.changeId; }))) drop = null;
    if (!rows.length) return '<p class="quiet">No current membership.</p>';
    return rows.map(function (row) {
      if (!form || form.row.id !== row.id) return rowHtml(ctx, row);
      return form.step === 'confirm' ? confirmHtml(ctx) : formHtml(ctx, desk);
    }).join('');
  }

  /** Asks the server for the new price, or makes the change that was shown. */
  function send(ctx, save) {
    var mine = form;
    var body = { toLocationId: mine.school, toPlanId: mine.planId, effectiveOn: mine.on, reason: mine.reason };
    if (mine.price.trim()) body.amountCents = centsOf(mine.price);
    if (save) {
      var shown = mine.preview;
      var ends = (shown.otherMemberships || []).filter(function (row) { return row.canEnd && !row.endsOn && mine.ticks.end[row.membershipId] === true; }).map(function (row) { return row.membershipId; });
      body.expectedCents = shown.amountCents;
      if (ends.length) body.alsoEnd = ends;
      if (shown.waitingChange) body.replaceWaiting = shown.waitingChange.transferId;
      if (shown.shared) body.confirmStudents = (shown.students || []).map(function (row) { return row.memberId; });
    } else body.preview = true;
    mine.busy = true;
    mine.problem = '';
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.row.id) + '/transfer', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var got = res.ok && res.body ? res.body : null;
      if (got && !save && got.preview) {
        mine.asked = false;
        if (got.same) mine.problem = 'They already have this membership. Pick another one.' + (got.waitingChange ? ' To stop the change saved for ' + day(got.waitingChange.effectiveOn) + ', close this and use Cancel this change.' : '');
        else { mine.preview = got; mine.ticks = { end: {}, replace: false, shared: false }; mine.step = 'confirm'; }
      } else if (got && save && !got.preview) {
        if (form === mine) form = null;
        var ending = (got.ended || []).concat(got.willEnd || []).map(function (row) { return ' ' + (row.planName || 'The other membership') + ' ends on ' + day(row.endsOn) + '.'; }).join('');
        ctx.toast('ok', got.idempotent ? 'They already have this membership. Nothing was changed.'
          : (got.waiting ? 'Saved. The membership and the price change on ' + day(got.effectiveOn) + '.' + ending + ' Nothing was charged.'
          : !got.billingFollowThrough ? 'Membership changed.' + ending + ' No payment schedule was updated, so check how this member pays.'
          : 'Membership changed.' + (got.nextBillOn ? ' The next payment is ' + ctx.money(got.amountCents) + ' on ' + day(got.nextBillOn) + '.' : '') + ending + ' Nothing was charged.'));
        ctx.memberChanged(mine.memberId);
      } else {
        mine.step = 'form';
        mine.asked = !!(res.body && res.body.error && res.body.error.code === 'price_required' && res.body.askManager !== true);
        mine.problem = res.offline ? (save ? 'No answer came back, so this may have been saved. Check the membership on this profile before you try again.' : 'The CRM did not answer. Nothing was changed. Try again.')
          : res.status === 503 ? 'Changing a membership is turned off. Nothing was changed.'
          : said(res, save ? 'That change was not saved. Try again.' : 'The new price could not be worked out. Try again.');
        if (save) { pull(ctx, !!mine.lists.old); ctx.memberChanged(mine.memberId); }
      }
      ctx.render();
    });
  }

  /** Cancels the change that waits, after the yes in the page. Nothing is charged and no bill changes. */
  function cancelWaiting(ctx) {
    var mine = drop;
    mine.busy = true;
    mine.problem = '';
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.row.id) + '/transfer/' + encodeURIComponent(mine.row.changeId) + '/cancel', { method: 'POST', body: {} }).then(function (res) {
      mine.busy = false;
      if (res.ok && res.body && res.body.cancelled === true) {
        if (drop === mine) drop = null;
        ctx.toast('ok', 'The change to ' + (res.body.planName || mine.row.changeTo) + ' was canceled. Nothing was charged.');
        ctx.memberChanged(mine.memberId);
      } else if (res.status === 404) {
        // It is not waiting any more: it happened this morning, or somebody canceled it. The profile is read again.
        if (drop === mine) drop = null;
        ctx.toast('bad', said(res, 'That change is not waiting any more. Nothing was changed.'));
        ctx.memberChanged(mine.memberId);
      } else {
        mine.problem = res.offline ? 'No answer came back, so the change may have been canceled. Check the membership on this profile before you try again.'
          : res.status === 503 ? 'Changing a membership is turned off. Nothing was changed.'
          : said(res, 'The change was not canceled. Try again.');
        ctx.memberChanged(mine.memberId);
      }
      ctx.render();
    });
  }

  function handle(act, el, ctx, memberId, desk) {
    if (String(act || '').indexOf('pc-') !== 0) return false;
    if (act === 'pc-field' || (form && form.busy) || (drop && drop.busy)) return true;
    if (act === 'pc-open') {
      var row = ((desk && desk.memberships) || []).filter(function (m) { return m.id === el.getAttribute('data-id') && m.canChange; })[0];
      if (!row) return true;
      form = { memberId: memberId, row: row, step: 'form', school: row.locationId, planId: '', on: ctx.today, price: '', reason: '', lists: null, preview: null, ticks: { end: {}, replace: false, shared: false }, asked: false, problem: '', busy: false };
      drop = null;
      pull(ctx, false);
    } else if (act === 'pc-drop') {
      var waits = ((desk && desk.memberships) || []).filter(function (m) { return m.id === el.getAttribute('data-id') && m.canChange && m.changeOn && m.changeId; })[0];
      if (!waits) return true;
      drop = { memberId: memberId, row: waits, busy: false, problem: '' };
      form = null;
    } else if (act === 'pc-drop-no') drop = null;
    else if (act === 'pc-drop-yes') { if (drop) cancelWaiting(ctx); return true; }
    else if (!form) return true;
    else if (act === 'pc-close') form = null;
    else if (act === 'pc-back') { form.step = 'form'; form.problem = ''; }
    else if (act === 'pc-lists') pull(ctx, el.getAttribute('data-old') === '1');
    else if (act === 'pc-next') {
      form.problem = !form.planId ? 'Pick the new membership.' : dayProblem(form.on, ctx.today)
        || (form.price.trim() && centsOf(form.price) === null ? 'Enter the agreed price like 120 or 120.50.' : '');
      if (!form.problem) { send(ctx, false); return true; }
    } else if (act === 'pc-save' && form.step === 'confirm') {
      form.problem = form.preview.waitingChange && !form.ticks.replace ? 'Tick the box to replace the change that is already saved. Or go back.'
        : form.preview.shared && !form.ticks.shared ? 'Tick the box to change it for every student named. Or go back.' : '';
      if (!form.problem) { send(ctx, true); return true; }
    }
    ctx.render();
    return true;
  }

  /** Typing keeps the cursor: only a new school draws the form again. */
  function change(el, ctx, done) {
    if (!el.getAttribute || el.getAttribute('data-act') !== 'pc-field') return false;
    var key = el.getAttribute('data-key');
    if (!form || form.busy) return true;
    if (el.type === 'checkbox') {
      if (key === 'end') form.ticks.end[el.getAttribute('data-id')] = el.checked === true;
      else if (key === 'replace' || key === 'shared') form.ticks[key] = el.checked === true;
      return true;
    }
    if (key !== 'school') { form[key] = el.value; return true; }
    if (!done || form.school === el.value) return true;
    form.school = el.value;
    form.planId = '';
    pull(ctx, false);
    ctx.render();
    return true;
  }

  root.CrmPlanChange = { html: html, handle: handle, change: change, close: function () { form = null; drop = null; } };
})(typeof window !== 'undefined' ? window : globalThis);
