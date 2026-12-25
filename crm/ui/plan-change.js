/* The Membership card on a live profile, and moving someone to another price or school. The server
 * works out the new price first and staff confirm it. It counts as changed only when the server says so. */
(function (root) {
  'use strict';

  var form = null; // { memberId, row, step, school, planId, on, price, reason, lists, preview, problem, busy }
  var STATUS = { hold: 'On hold', past_due: 'Payment overdue', pending_cancel: 'Cancels soon' };

  function day(iso) { return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
  function centsOf(text) {
    var typed = String(text || '').trim();
    if (!/^\$?\s*(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(typed)) return null;
    return Math.round(Number(typed.replace(/[$,\s]/g, '')) * 100);
  }
  function said(res, fallback) { return (res.body && res.body.error && res.body.error.message) || fallback; }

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
    return '<button type="button" class="' + cls + '" data-act="' + act + '"' + (extra || '') + (form && form.busy ? ' disabled' : '') + '>' + label + '</button>';
  }

  function rowHtml(ctx, row) {
    var esc = ctx.esc;
    return '<div class="split"><div><strong>' + esc(row.planName || 'Membership') + '</strong>' +
      '<span class="meta">' + esc([ctx.schoolName(row.locationId), STATUS[row.status], row.withNames ? 'shared with ' + row.withNames : ''].filter(Boolean).join(' · ')) + '</span></div></div>' +
      (row.changeOn ? '<p class="meta">Changes to ' + esc(row.changeTo) + ' on ' + esc(day(row.changeOn)) + '.</p>' : '') +
      (row.canChange ? button('pc-open', 'Change membership', 'big', ' data-id="' + esc(row.id) + '" aria-label="Change ' + esc(row.planName || 'membership') + '"') : '');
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
      (desk.canSetPrice ? field('price', 'Special price, in dollars (optional)', form.price, ' inputmode="decimal" autocomplete="off" placeholder="List price"') : '') +
      field('reason', 'Why? (optional)', form.reason, ' maxlength="300" autocomplete="off"') +
      problemHtml(ctx) + '<div class="pipe-actions">' + button('pc-next', form.busy ? 'Checking…' : 'Next', 'big primary') + button('pc-close', 'Cancel', 'big') + '</div></div>';
  }
  function problemHtml(ctx) { return form.problem ? '<p class="note" role="alert">' + ctx.esc(form.problem) + '</p>' : ''; }

  function confirmHtml(ctx) {
    var esc = ctx.esc;
    var next = form.preview;
    var price = ctx.money(next.amountCents) + ' ' + next.pays.split(',')[0];
    return '<div class="life-form card"><strong>Change to ' + esc(next.planName) + '?</strong>' +
      '<p>' + (next.nowCents == null ? '' : 'They pay ' + esc(ctx.money(next.nowCents)) + ' now. ') + 'The new price is <strong>' + esc(price) + '</strong>.</p>' +
      '<p class="meta">' + (next.waiting ? 'The change happens on ' + esc(day(next.effectiveOn)) + '. Until then they are billed as they are now.' : 'The change happens now.') +
      (next.nextBillOn ? ' Their next payment is still ' + esc(day(next.nextBillOn)) + '.' : '') + ' Nothing is charged by this change.</p>' +
      (next.cancelsLater ? '<p class="note">The change to ' + esc(ctx.money(next.cancelsLater.cents)) + ' on ' + esc(day(next.cancelsLater.on)) + ' is canceled.</p>' : '') +
      (form.row.withNames ? '<p class="note">This also changes it for ' + esc(form.row.withNames) + '.</p>' : '') +
      (next.gymdeskCollects ? '<p class="note">GymDesk still collects the next payment. Change it in GymDesk too, or the family pays the old price.</p>' : '') +
      problemHtml(ctx) + '<div class="pipe-actions">' + button('pc-save', form.busy ? 'Saving…' : 'Yes, change it', 'big primary') + button('pc-back', 'Back', 'big') + '</div></div>';
  }

  function html(ctx, who, desk) {
    if (!desk) return '<p class="quiet">Loading the membership.</p>';
    var rows = desk.memberships || [];
    if (form && form.memberId !== who.id) form = null;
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
    if (save) body.expectedCents = mine.preview.amountCents; else body.preview = true;
    mine.busy = true;
    mine.problem = '';
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.row.id) + '/transfer', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var got = res.ok && res.body ? res.body : null;
      if (got && !save && got.preview) {
        if (got.same) mine.problem = 'They already have this membership. Pick another one.';
        else { mine.preview = got; mine.step = 'confirm'; }
      } else if (got && save && !got.preview) {
        if (form === mine) form = null;
        ctx.toast('ok', got.idempotent ? 'They already have this membership. Nothing was changed.'
          : got.waiting ? 'Saved. The change happens on ' + day(got.effectiveOn) + '. Nothing was charged.'
          : !got.billingFollowThrough ? 'Membership changed. No payment schedule was updated, so check how this member pays.'
          : 'Membership changed.' + (got.nextBillOn ? ' The next payment is ' + ctx.money(got.amountCents) + ' on ' + day(got.nextBillOn) + '.' : '') + ' Nothing was charged.');
        ctx.memberChanged(mine.memberId);
      } else {
        mine.step = 'form';
        mine.problem = res.offline ? (save ? 'No answer came back, so this may have been saved. Check the membership on this profile before you try again.' : 'The CRM did not answer. Nothing was changed. Try again.')
          : res.status === 503 ? 'Changing a membership is turned off. Nothing was changed.'
          : said(res, save ? 'That change was not saved. Try again.' : 'The new price could not be worked out. Try again.');
        if (save) { pull(ctx, !!mine.lists.old); ctx.memberChanged(mine.memberId); }
      }
      ctx.render();
    });
  }

  function handle(act, el, ctx, memberId, desk) {
    if (String(act || '').indexOf('pc-') !== 0) return false;
    if (act === 'pc-field' || (form && form.busy)) return true;
    if (act === 'pc-open') {
      var row = ((desk && desk.memberships) || []).filter(function (m) { return m.id === el.getAttribute('data-id') && m.canChange; })[0];
      if (!row) return true;
      form = { memberId: memberId, row: row, step: 'form', school: row.locationId, planId: '', on: ctx.today, price: '', reason: '', lists: null, preview: null, problem: '', busy: false };
      pull(ctx, false);
    } else if (!form) return true;
    else if (act === 'pc-close') form = null;
    else if (act === 'pc-back') { form.step = 'form'; form.problem = ''; }
    else if (act === 'pc-lists') pull(ctx, el.getAttribute('data-old') === '1');
    else if (act === 'pc-next') {
      form.problem = !form.planId ? 'Pick the new membership.' : !form.on ? 'Pick the day it starts.'
        : form.price.trim() && centsOf(form.price) === null ? 'Enter the special price like 120 or 120.50.' : '';
      if (!form.problem) { send(ctx, false); return true; }
    } else if (act === 'pc-save' && form.step === 'confirm') { send(ctx, true); return true; }
    ctx.render();
    return true;
  }

  /** Typing keeps the cursor: only a new school draws the form again. */
  function change(el, ctx, done) {
    if (!el.getAttribute || el.getAttribute('data-act') !== 'pc-field') return false;
    var key = el.getAttribute('data-key');
    if (!form || form.busy) return true;
    if (key !== 'school') { form[key] = el.value; return true; }
    if (!done || form.school === el.value) return true;
    form.school = el.value;
    form.planId = '';
    pull(ctx, false);
    ctx.render();
    return true;
  }

  root.CrmPlanChange = { html: html, handle: handle, change: change, close: function () { form = null; } };
})(typeof window !== 'undefined' ? window : globalThis);
