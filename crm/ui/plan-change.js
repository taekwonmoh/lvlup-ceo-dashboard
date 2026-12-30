/* The Membership card on a live profile, and moving someone to another price or school. The server
 * works out the new price first and staff confirm it. It counts as changed only when the server says so. */
(function (root) {
  'use strict';

  var form = null; // { memberId, row, step, school, planId, on, price, reason, lists, preview, ticks, asked, problem, busy }
  // An upgrade adds: up (what staff picked), student, fresh (the amounts shown answer what is picked), stopped, checking, seq, sent.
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
  /** 'a month' is said next to a price. After a verb it is 'monthly'. */
  function often(pays) { return { 'a month': 'monthly', 'a week': 'weekly', 'a year': 'yearly' }[rhythm(pays)] || rhythm(pays); }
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
    // for=change: this list has ADP, Tiger Leaders and Legacy. The list for signing somebody up never does.
    ctx.api('/v1/enroll/plans?for=change&locationId=' + encodeURIComponent(mine.school) + (old ? '&old=1' : '')).then(function (res) {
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

  /** The plan that is picked, from the lists. */
  function pickedPlan() {
    var lists = (form && form.lists) || {};
    return (lists.plans || []).concat(lists.old || []).filter(function (p) { return p.planId === form.planId; })[0] || null;
  }
  /** The Legacy price is the owner's alone. Nobody else is offered a price box for a Legacy student or a Legacy plan. */
  function mayType(desk) {
    if (!desk || !desk.canSetPrice) return false;
    var plan = pickedPlan();
    var legacy = form.row.legacy === true || !!(plan && plan.legacy === true);
    return !legacy || desk.canSetLegacyPrice === true;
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
      (mayType(desk) ? field('price', 'Agreed price, in dollars' + (form.asked ? '' : ' (optional)'), form.price, ' inputmode="decimal" autocomplete="off" placeholder="List price"') : '') +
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
  /**
   * An upgrade fee that is not paid, and this change takes the student out of the program. The server only
   * sends this to an owner (everybody else is stopped with its sentence), and saves only with the tick.
   */
  function feeHtml(ctx, fee) {
    return '<p class="note">' + ctx.esc(fee.message || 'The upgrade fee is not paid.') + '</p>' +
      tick(ctx, 'fee', '', fee.tick || 'Leave the fee open. It stays on the list of upgrade payments.');
  }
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
      (next.unpaidFee ? feeHtml(ctx, next.unpaidFee) : '') +
      (form.row.split ? '<p class="note">This bill is split between two parents. A share that is more than a parent agreed to is not charged. If the price goes up or the rhythm changes, both parents must agree before that bill.</p>' : '') +
      (next.gymdeskCollects ? '<p class="note">The CRM does not collect the next payment yet. Ask an owner to check this bill before the change.</p>' : '') +
      // The server adds this to a manager's change that is not an upgrade, for a prepaid student. Shown as it comes. Absent while the upgrade switch is off.
      (next.prepaid && next.prepaid.message ? '<p class="note">' + esc(next.prepaid.message) + '</p>' : '') +
      problemHtml(ctx) + '<div class="pipe-actions">' + button('pc-save', form.busy ? 'Saving…' : 'Yes, change it', 'big primary') + button('pc-back', 'Back', 'big') + '</div></div>';
  }

  /* The Upgrade step. It is drawn only when the server's answer carries `upgrade`, which it does only while the
   * upgrade switch is on. Every amount here is the server's. The page works out no price, no fee and no date. */
  var ROW = 'flex-direction:row;align-items:center;gap:10px;min-height:44px;font-size:inherit;color:inherit;font-weight:650';
  var BOX = 'width:24px;height:24px;min-height:24px;flex:none';
  var OFFS = [5000, 7500, 10000];
  var PICKS = { 'up-promo': 1, 'up-fee': 1, 'up-when': 1, 'up-keep': 1, 'up-rhythm': 1, 'up-choice': 1, 'up-year': 1, 'up-merge': 1, 'up-adult': 1, 'up-agreed': 1, end: 1, replace: 1, shared: 1, fee: 1 };

  function upgrading() { return !!(form && form.step === 'confirm' && form.preview && form.preview.upgrade && form.up); }
  /** What staff have picked so far. The first answer of the server fills it in. */
  function startUpgrade(mine, got) {
    var u = got.upgrade;
    var pre = u.prepaid || {};
    mine.up = {
      promoId: '',
      accessOn: '', feePick: '0', feeOther: '', feeNote: '', feeWhen: (u.fee && u.fee.when) === 'start' ? 'start' : 'now', keep: 0, year: false, merge: !!(u.merge && u.merge.picked === true),
      rhythm: pre.rhythm || '', periods: pre.rhythm && pre.periodsLeft != null ? String(pre.periodsLeft) : '', choice: pre.choice || '', adult: false, agreed: false,
    };
    mine.fresh = true;
    mine.stopped = false;
    mine.checking = false;
    mine.seq = (mine.seq || 0) + 1;
    mine.sent = JSON.stringify(askBody(mine));
  }
  /** Money off the fee, in cents. 0 for none, null for an amount that cannot be read. */
  function offCents(up) {
    if (up.feePick === '0') return 0;
    if (up.feePick !== 'other') return Number(up.feePick) || 0;
    return up.feeOther.trim() ? centsOf(up.feeOther) : 0;
  }
  function periodsOf(up) { return /^\d{1,2}$/.test(up.periods.trim()) ? Number(up.periods.trim()) : null; }
  function endsTicked(mine) {
    return ((mine.preview && mine.preview.otherMemberships) || []).filter(function (row) { return row.canEnd && !row.endsOn && mine.ticks.end[row.membershipId] === true; }).map(function (row) { return row.membershipId; });
  }
  /** The choices, as the server takes them. A save adds the yes of the family and the amounts that were on the screen. */
  function choices(mine, save) {
    var up = mine.up;
    var shown = mine.preview.upgrade;
    var out = { feeWhen: up.feeWhen, keepOldBills: up.keep };
    var off = offCents(up);
    if (up.accessOn) out.accessOn = up.accessOn;
    // A promotion goes by its id only. The server reads what it gives.
    if (up.promoId) out.promoId = up.promoId;
    else if (off) { out.feeDiscountCents = off; out.feeDiscountNote = up.feeNote.trim(); }
    if (up.year) out.payInFull = true;
    if (up.merge) out.mergeAddOn = true;
    if (shown.prepaid && up.rhythm) {
      out.prepaid = { rhythm: up.rhythm };
      if (periodsOf(up) !== null) out.prepaid.periodsLeft = periodsOf(up);
      if (up.choice) out.prepaid.choice = up.choice;
    }
    if (up.adult) out.backgroundCheck = true;
    if (save) {
      out.agreed = true;
      if (shown.fee && typeof shown.fee.dueCents === 'number') out.expectedFeeCents = shown.fee.dueCents;
      if (up.year && shown.year && typeof shown.year.lumpCents === 'number') out.expectedLumpCents = shown.year.lumpCents;
      else if (shown.prepaid && up.choice === 'lump' && typeof shown.prepaid.lumpCents === 'number') out.expectedLumpCents = shown.prepaid.lumpCents;
    }
    return out;
  }
  /** What is asked of the server each time a choice changes. Nothing is saved by it. */
  function askBody(mine) {
    var body = { toLocationId: mine.school, toPlanId: mine.planId, effectiveOn: mine.on, reason: mine.reason };
    var ends = endsTicked(mine);
    if (mine.price.trim()) body.amountCents = centsOf(mine.price);
    if (ends.length) body.alsoEnd = ends;
    body.preview = true;
    body.upgrade = choices(mine, false);
    return body;
  }
  /** Something typed that cannot be sent. Empty when it can. */
  function typedProblem(mine, ctx) {
    return dayProblem(mine.on, ctx.today)
      || (mine.price.trim() && centsOf(mine.price) === null ? 'Enter the agreed price like 120 or 120.50.' : '')
      || (offCents(mine.up) === null ? 'Enter the money off like 50 or 62.50.' : '')
      || (mine.up.rhythm && mine.up.periods.trim() && periodsOf(mine.up) === null ? 'Type how many pay periods are left.' : '');
  }
  /** After each answer: a choice the server no longer offers is taken back, so it is never sent again. */
  function settle(mine, before) {
    var got = mine.preview;
    var u = got.upgrade;
    var up = mine.up;
    var ends = {};
    (got.otherMemberships || []).forEach(function (row) { if (row.canEnd && !row.endsOn && mine.ticks.end[row.membershipId] === true) ends[row.membershipId] = true; });
    mine.ticks.end = ends;
    if (!got.waitingChange || !before.waitingChange || before.waitingChange.transferId !== got.waitingChange.transferId) mine.ticks.replace = false;
    if (!got.shared || JSON.stringify((before.students || []).map(function (row) { return row.memberId; })) !== JSON.stringify((got.students || []).map(function (row) { return row.memberId; }))) mine.ticks.shared = false;
    if (up.promoId && !(u.promos || []).some(function (row) { return row.id === up.promoId; })) up.promoId = '';
    if (!(u.promo && u.promo.offered) || (typeof u.promo.mostKeep === 'number' && up.keep > u.promo.mostKeep)) up.keep = 0;
    if (!(u.year && u.year.offered)) up.year = false;
    if (!u.merge) up.merge = false;
    if (!(u.fee && u.fee.listCents > 0 && !u.fee.why && u.fee.maxDiscountCents > 0)) { up.feePick = '0'; up.feeOther = ''; up.feeNote = ''; }
    if (!(u.prepaid && u.prepaid.canChoose)) { up.rhythm = ''; up.periods = ''; up.choice = ''; }
  }
  /** Asks the server again after a choice changed. The yes of the family is taken off, because the amounts may be new. */
  function recheck(ctx, keep) {
    var mine = form;
    if (!upgrading()) return;
    mine.up.agreed = false;
    mine.fresh = false;
    mine.seq += 1;
    var seq = mine.seq;
    if (!keep) mine.problem = '';
    var wrong = typedProblem(mine, ctx);
    mine.sent = JSON.stringify(wrong ? [wrong, mine.on, mine.price, mine.up.feeOther, mine.up.periods] : askBody(mine));
    if (wrong) { mine.checking = false; mine.stopped = true; mine.problem = wrong; ctx.render(); return; }
    mine.checking = true;
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.row.id) + '/transfer', { method: 'POST', body: askBody(mine) }).then(function (res) {
      if (form !== mine || mine.seq !== seq || mine.step !== 'confirm') return;
      mine.checking = false;
      var got = res.ok && res.body && res.body.preview ? res.body : null;
      if (got && got.same) {
        mine.step = 'form';
        mine.problem = 'They already have this membership. Pick another one.';
      } else if (got && got.upgrade) {
        var before = mine.preview;
        mine.preview = got;
        mine.stopped = false;
        mine.fresh = true;
        settle(mine, before);
      } else if (got) {
        // No longer an upgrade. It is the plain change again, asked from the start.
        mine.preview = got;
        mine.up = null;
        mine.ticks = { end: {}, replace: false, shared: false };
        mine.problem = '';
      } else {
        mine.stopped = true;
        mine.problem = res.offline ? 'The CRM did not answer. Nothing was changed. Try again.'
          : res.status === 503 ? 'Changing a membership is turned off. Nothing was changed.'
          : said(res, 'The new price could not be worked out. Try again.');
        // The promotion ended or was turned off since it was shown. It is taken off, and the amounts are read again without it.
        if (res.body && res.body.error && res.body.error.code === 'promo_gone' && mine.up.promoId) {
          mine.up.promoId = '';
          mine.up.keep = 0;
          recheck(ctx, true);
          return;
        }
      }
      ctx.render();
    });
  }

  function upTick(ctx, key, label, on, locked) {
    return '<label style="' + ROW + '"><input type="checkbox" style="' + BOX + '" data-act="pc-field" data-key="' + key + '"' + (on ? ' checked' : '') + (locked || form.busy ? ' disabled' : '') + '> <span>' + ctx.esc(label) + '</span></label>';
  }
  function upPick(ctx, key, value, label, on) {
    return '<label style="' + ROW + '"><input type="radio" name="pc-' + key + '" style="' + BOX + '" data-act="pc-field" data-key="' + key + '" value="' + ctx.esc(value) + '"' + (on ? ' checked' : '') + (form.busy ? ' disabled' : '') + '> <span>' + ctx.esc(label) + '</span></label>';
  }
  /** A box in the Upgrade step. One that is typed in keeps its cursor while the amounts are read again. */
  function upBox(ctx, key, label, value, attrs) {
    return '<label>' + ctx.esc(label) + '<input id="pc-' + key + '"' + (/type="date"/.test(attrs || '') ? '' : ' data-caret="pc-up"') + ' data-act="pc-field" data-key="' + key + '" value="' + ctx.esc(value) + '"' + (attrs || '') + (form.busy ? ' disabled' : '') + '></label>';
  }

  function upgradeHtml(ctx, desk) {
    var esc = ctx.esc;
    var next = form.preview;
    var u = next.upgrade;
    var up = form.up;
    var who = form.student || 'This student';
    var program = u.programName || next.planName;
    var t = u.tuition || {};
    var fee = u.fee || {};
    var promo = u.promo || {};
    var access = u.access || {};
    var year = u.year;
    var pre = u.prepaid;
    var merge = u.merge;
    var check = u.backgroundCheck || {};
    var pays = rhythm(t.pays || next.pays);
    var live = !form.stopped; // After a stop the amounts of the last answer no longer match what is picked, so they are not shown.
    var money = function (cents) { return ctx.money(cents); };
    var p = function (text, cls) { return '<p' + (cls ? ' class="' + cls + '"' : '') + '>' + esc(text) + '</p>'; };
    var ask = function (text) { return '<p><strong>' + esc(text) + '</strong></p>'; };
    // Only an owner changes the price of an upgrade that has a set one. canSetLegacyPrice is how the server says "this login is an owner".
    // A server from before that rule does not send it, and then the box is where it was.
    var setPrice = u.kind !== 'legacy' && u.kind !== 'merge' && t.rule !== 'typed' && !!desk && desk.canSetLegacyPrice === false;
    var priceBox = function (label) { return desk && desk.canSetPrice && !setPrice && (u.kind !== 'legacy' || desk.canSetLegacyPrice === true) ? upBox(ctx, 'price', label, form.price, ' inputmode="decimal" autocomplete="off"') : ''; };
    var html = '<div class="life-form card"><strong>Upgrade</strong>' + p(who + ' is moving to ' + program + '.');

    if (u.kind === 'legacy') html += p('Legacy is by invitation.');
    if (live && t.newCents != null) {
      html += t.rule === 'typed' ? p('Agreed price is ' + money(t.newCents) + ' ' + pays + '. A manager typed this price.')
        : t.rule === 'legacy' ? p('Legacy tuition is ' + money(t.newCents) + ' ' + pays + '. It replaces the tuition ' + who + ' pays now.')
        : t.rule === 'standard_plus' || t.rule === 'current_plus' ? p('New tuition is ' + money(t.newCents) + ' ' + pays + '. That is ' + money(t.standardCents) + ' plus ' + money(t.addCents) + '.') : '';
      if (t.threeX && t.threeX.message && t.rule === 'standard_plus') html += p(t.threeX.message, 'meta');
    }
    if (pays) html += p('The family keeps paying ' + often(pays) + '. The bill day does not change.', 'meta');
    if (!pre) html += priceBox('Agreed price, if the family was promised a different one');
    // A manager types other prices. The Legacy price is the owner's alone, so the box is not here for them.
    if (u.kind === 'legacy' && desk && desk.canSetPrice && desk.canSetLegacyPrice !== true) html += p('Only an owner sets another Legacy price.', 'meta');
    if (setPrice && desk.canSetPrice && !pre) html += p('Only an owner sets another price for an upgrade.', 'meta');

    html += upBox(ctx, 'on', 'New price starts', form.on, ' type="date" min="' + esc(ctx.today) + '"') + p('The first bill on or after this day is at the new price.', 'meta') +
      upBox(ctx, 'up-accessOn', 'Class access starts', up.accessOn || access.accessOn || form.on, ' type="date"' + (access.min ? ' min="' + esc(access.min) + '"' : '') + (access.max ? ' max="' + esc(access.max) + '"' : '')) +
      p('Pick the day ' + who + ' can join ' + program + ' classes. It can be before the new price starts.', 'meta');

    if (fee.why === 'tiger_leader') html += p('No upgrade fee. ' + who + ' already paid it as a Tiger Leader.');
    else if (fee.why === 'already_paid') html += p('No upgrade fee. It was already paid.');
    else if (fee.why === 'already_open') html += p('No new upgrade fee. An upgrade fee from before is still open under Upgrade payments.');
    else if (fee.why === 'merge' && !merge) html += p('No upgrade fee. ' + who + ' already has the ADP add-on.');
    // Dated promotions. The server sends the list only while its switch is on, and only the ones that run today.
    var promos = u.promos || [];
    var mine = promos.filter(function (row) { return row.id === up.promoId; })[0] || null;
    var promosHtml = !promos.length ? '' : ask('Is a promotion running?') + upPick(ctx, 'up-promo', '', 'No promotion', !mine) +
      promos.map(function (row) { return upPick(ctx, 'up-promo', row.id, row.name + '. ' + row.words, up.promoId === row.id); }).join('');
    if (!(fee.listCents > 0 && !fee.why)) html += promosHtml;
    if (fee.listCents > 0 && !fee.why) {
      var most = Number(fee.maxDiscountCents) || 0;
      html += p('Upgrade fee is ' + money(fee.listCents) + '. It is not taxed. It is never returned. It does not pay tuition.') + promosHtml;
      if (mine) html += live && fee.discountCents > 0 ? p('Fee after the promotion is ' + money(fee.dueCents) + '.') : '';
      else if (most <= 0) html += p(promos.length ? 'Only an owner can take money off this fee by hand.' : 'Only an owner can take money off this fee.', 'meta');
      else {
        html += ask('Is there a promotion on the fee?') + upPick(ctx, 'up-fee', '0', 'No', up.feePick === '0') +
          OFFS.filter(function (cents) { return cents <= most && cents <= fee.listCents; }).map(function (cents) { return upPick(ctx, 'up-fee', String(cents), money(cents) + ' off', up.feePick === String(cents)); }).join('') +
          upPick(ctx, 'up-fee', 'other', 'Other amount', up.feePick === 'other') +
          (most < fee.listCents ? p('You can take up to ' + money(most) + ' off. Only an owner can take off more.', 'meta') : '') +
          (up.feePick === 'other' ? upBox(ctx, 'up-feeOther', 'Other amount', up.feeOther, ' inputmode="decimal" autocomplete="off"') : '') +
          (up.feePick !== '0' ? upBox(ctx, 'up-feeNote', 'Name the promotion', up.feeNote, ' maxlength="200" autocomplete="off"') : '') +
          (live && fee.discountCents > 0 ? p('Fee after the promotion is ' + money(fee.dueCents) + '.') : '');
      }
      if (fee.dueCents > 0) {
        html += ask('When do we charge the fee?') + upPick(ctx, 'up-when', 'now', 'Today', up.feeWhen !== 'start') +
          upPick(ctx, 'up-when', 'start', 'On ' + day(next.effectiveOn) + ', the day the new price starts', up.feeWhen === 'start') +
          (live && fee.card ? p('On a card the fee is ' + money(fee.dueCents) + ' plus a card fee of ' + money(fee.card.feeCents) + '. The total is ' + money(fee.card.totalCents) + '.') : '') +
          (live && fee.bank ? p('From a bank account the fee is ' + money(fee.dueCents) + ' plus a bank fee of ' + money(fee.bank.feeCents) + '. The total is ' + money(fee.bank.totalCents) + '.') : '') +
          p('Nothing is charged when you save. A school lead or an owner presses Charge fee.', 'meta');
      }
    }

    if (promo.offered) {
      var kept = promo.keptDates || [];
      // With dated promotions on, the picked promotion says how many bills can keep the old price.
      var mostKeep = typeof promo.mostKeep === 'number' ? promo.mostKeep : 2;
      html += ask('Is there a promotion on tuition?') + upPick(ctx, 'up-keep', '0', 'No. The new price starts with the first bill.', up.keep === 0) +
        (mostKeep >= 1 ? upPick(ctx, 'up-keep', '1', 'Old price for 1 more bill', up.keep === 1) : '') + (mostKeep >= 2 ? upPick(ctx, 'up-keep', '2', 'Old price for 2 more bills', up.keep === 2) : '') +
        (!live || promo.keepOldBills !== up.keep ? ''
          : up.keep === 1 && kept.length >= 1 ? p('The bill on ' + day(kept[0]) + ' stays ' + money(promo.oldCents) + '. The new price starts with the bill on ' + day(promo.firstNewBillOn) + '.')
          : up.keep === 2 && kept.length >= 2 ? p('The bills on ' + day(kept[0]) + ' and ' + day(kept[1]) + ' stay ' + money(promo.oldCents) + '. The new price starts with the bill on ' + day(promo.firstNewBillOn) + '.') : '');
    } else if (promo.whyNot === 'split') html += p('This bill is split between two payers. The tuition promotion is not offered here. Ask an owner.');
    else if (promo.whyNot === 'paid_in_full') html += p('The tuition promotion is not used with paid in full.');
    else if (promo.whyNot === 'not_lower') html += p('The price this student pays now is not lower than the new price. The tuition promotion is not offered here.');
    else if (promo.whyNot === 'hold') html += p('This bill is paused for a hold. The tuition promotion is not offered here. Ask an owner.');

    if (year && year.offered) {
      html += upTick(ctx, 'up-year', 'Pay a year in full', up.year) +
        (live ? p('One year is ' + year.payments + ' payments of ' + money(year.eachCents) + '. That is ' + money(year.fullCents) + '. Less 15 percent it is ' + money(year.lumpCents) + '. The family saves ' + money(year.savesCents) + '.') : '') +
        (live && up.year && year.picked ? p('It covers the bills from ' + day(year.from) + ' through ' + day(year.through) + '. The next bill after that is on ' + day(year.nextBillOn) + '.') +
          p('The card fee is added when it is charged. A school lead or an owner presses Charge the year.', 'meta') : '');
    } else if (year && year.whyNot === 'rhythm') html += p('Paid in full is for families who pay monthly or every 4 weeks. Ask an owner.');
    else if (year && year.whyNot === 'split') html += p('This bill is split between two payers. Paid in full is not offered here. Ask an owner.');
    else if (year && year.whyNot === 'hold') html += p('This bill is paused for a hold. Paid in full is not offered here. Ask an owner.');
    else if (year && year.whyNot && up.keep > 0) html += p('The tuition promotion is not used with paid in full.');

    if (pre) {
      html += p(pre.paidThroughOn ? who + ' is prepaid through ' + day(pre.paidThroughOn) + '.' : who + ' is prepaid. We do not have the end date on file.');
      if (pre.canChoose) {
        var extra = pre.extra || {};
        var fits = pre.proposed && up.rhythm ? pre.proposed[up.rhythm] : null;
        var count = periodsOf(up);
        // The totals are the server's, and only for the rhythm and the number it was asked about.
        var known = live && pre.rhythm === up.rhythm && pre.periodsLeft === count && typeof pre.extraTotalCents === 'number' && (typeof pre.lumpCents === 'number' || !!pre.threeX);
        html += ask('How do we count the rest of the prepaid year?') +
          upPick(ctx, 'up-rhythm', 'monthly', 'By month. 12 payments a year. ' + (extra.monthly == null ? 'No price to count with here.' : money(extra.monthly) + ' each.'), up.rhythm === 'monthly') +
          upPick(ctx, 'up-rhythm', 'every_4_weeks', 'Every 4 weeks. 13 payments a year. ' + (extra.every_4_weeks == null ? 'No price to count with here.' : money(extra.every_4_weeks) + ' each.'), up.rhythm === 'every_4_weeks');
        if (up.rhythm) {
          html += upBox(ctx, 'up-periods', 'Pay periods left', up.periods, ' inputmode="numeric" autocomplete="off" maxlength="2"') +
            p(fits != null && pre.paidThroughOn ? fits + ' whole pay periods fit before ' + day(pre.paidThroughOn) + '. Change the number if the family agreed to something else.' : 'Type how many pay periods are left.', 'meta');
          if (count !== null) {
            html += ask('How does the family pay the extra?') +
              upPick(ctx, 'up-choice', 'extra', 'Each pay period.' + (known ? ' ' + count + ' payments of ' + money(extra[up.rhythm]) + '. Total ' + money(pre.extraTotalCents) + '.' : ''), up.choice === 'extra') +
              upPick(ctx, 'up-choice', 'lump', 'All at once.' + (known && typeof pre.lumpCents === 'number' ? ' ' + money(pre.extraTotalCents) + ' less ' + (pre.threeX && pre.threeX.lumpPercent ? pre.threeX.lumpPercent : 15) + ' percent is ' + money(pre.lumpCents) + '.' : ''), up.choice === 'lump');
          }
        }
        if (live && pre.threeX && pre.threeX.message && pre.rhythm === up.rhythm) html += p(pre.threeX.message, 'meta');
        html += priceBox('Bill after the prepaid time ends') + p('A school lead or an owner takes each of these payments. Nothing is charged by itself.', 'meta');
      }
    }

    if (merge) {
      var both = rhythm(merge.pays);
      html += p(who + ' has two bills. Standard is ' + money(merge.baseCents) + ' and the ADP add-on is ' + money(merge.addOnCents) + '. Both are ' + often(merge.pays) + ' and both are due on ' + day(merge.nextBillOn) + '.') +
        upTick(ctx, 'up-merge', 'Put them on one bill of ' + money(merge.totalCents) + ' ' + both, up.merge) +
        p('The family pays the same total on the same day. No fee is charged for this.', 'meta');
    }

    if (u.kind === 'legacy') {
      html += upTick(ctx, 'up-adult', who + ' is 18 or older', check.byBirthDate === true || up.adult, check.byBirthDate === true) +
        (live && check.due ? p('A one time background check of ' + money(check.cents) + ' is due. It is not charged here. We will remind you.') : '');
    }

    html += (u.warnings || []).map(function (row) { return row && row.message ? p(row.message, 'note') : ''; }).join('') +
      (next.movesSchool ? '<p class="note">This moves the student and the bill from ' + esc(ctx.schoolName(next.fromLocationId)) + ' to ' + esc(ctx.schoolName(next.toLocationId)) + '.</p>' : '') +
      (next.cancelsLater ? '<p class="note">The change to ' + esc(ctx.money(next.cancelsLater.cents)) + ' on ' + esc(day(next.cancelsLater.on)) + ' is canceled.</p>' : '') +
      (next.waitingChange ? waitingHtml(ctx, next.waitingChange) : '') +
      (next.shared ? sharedHtml(ctx, next) : '') +
      othersHtml(ctx, next) +
      (form.row.split ? '<p class="note">This bill is split between two parents. A share that is more than a parent agreed to is not charged. If the price goes up or the rhythm changes, both parents must agree before that bill.</p>' : '') +
      (next.gymdeskCollects ? '<p class="note">The CRM does not collect the next payment yet. Ask an owner to check this bill before the change.</p>' : '');

    var ready = form.fresh && up.agreed && !form.checking && !form.busy;
    return html + upTick(ctx, 'up-agreed', 'The family agreed to the fee and the new price', up.agreed) + problemHtml(ctx) +
      '<div class="pipe-actions"><button type="button" class="big primary" data-act="pc-save"' + (ready ? '' : ' disabled') + '>' + (form.busy ? 'Saving…' : form.checking ? 'Checking…' : 'Save upgrade') + '</button>' +
      button('pc-back', 'Back', 'big') + '</div></div>';
  }

  /** What is said once an upgrade is saved. The fee is charged by a press, never by the save. */
  function upgradeSaved(ctx, mine, got) {
    var view = got.upgrade;
    var who = mine.student || view.memberName || 'The student';
    var fee = (view.dues || []).filter(function (row) { return row.kind === 'fee' && row.state === 'due'; })[0];
    var ending = (got.ended || []).concat(got.willEnd || []).map(function (row) { return ' ' + (row.planName || 'The other membership') + ' ends on ' + day(row.endsOn) + '.'; }).join('');
    return 'Saved. ' + who + ' moves to ' + (view.programName || got.planName || 'the new membership') + ' on ' + day(view.startOn || got.effectiveOn) + '.' + ending +
      (!got.waiting && got.billingFollowThrough === false ? ' No payment schedule was updated, so check how this member pays.' : '') + ' Nothing was charged.' +
      (!fee ? '' : fee.dueOn > ctx.today ? ' The upgrade fee is due on ' + day(fee.dueOn) + '. It will be on the list of upgrade payments to take.'
        : fee.canTake ? ' The upgrade fee is ready to charge under Upgrade payments.'
        : fee.why === 'role' ? ' Ask a school lead or an owner to charge the upgrade fee today.' : '');
  }

  /** A choice in the Upgrade step. The amounts are read again once the choice is made. Typing only keeps what was typed. */
  function upChange(el, ctx, key, done) {
    var up = form.up;
    var box = el.type === 'checkbox';
    var on = el.checked === true;
    if (el.type === 'radio' && !on) return;
    if (key === 'on' || key === 'price') form[key] = el.value;
    else if (key === 'end') form.ticks.end[el.getAttribute('data-id')] = on;
    else if (key === 'replace' || key === 'shared' || key === 'fee') form.ticks[key] = on;
    else if (key === 'up-agreed') up.agreed = on;
    else if (key === 'up-accessOn') up.accessOn = el.value;
    else if (key === 'up-promo') {
      // A promotion takes the place of money off by hand, and of the bills at the old price another promotion allowed.
      up.promoId = (form.preview.upgrade.promos || []).some(function (row) { return row.id === el.value; }) ? String(el.value) : '';
      up.feePick = '0'; up.feeOther = ''; up.feeNote = ''; up.keep = 0;
    }
    else if (key === 'up-fee') { up.feePick = OFFS.indexOf(Number(el.value)) >= 0 || el.value === 'other' ? String(el.value) : '0'; if (up.feePick === '0') { up.feeOther = ''; up.feeNote = ''; } }
    else if (key === 'up-feeOther') up.feeOther = el.value;
    else if (key === 'up-feeNote') up.feeNote = el.value;
    else if (key === 'up-when') up.feeWhen = el.value === 'start' ? 'start' : 'now';
    else if (key === 'up-keep') { up.keep = el.value === '1' ? 1 : el.value === '2' ? 2 : 0; if (up.keep) up.year = false; }
    else if (key === 'up-year') { up.year = box && on; if (up.year) up.keep = 0; }
    else if (key === 'up-adult') up.adult = box && on;
    else if (key === 'up-rhythm') {
      up.rhythm = el.value === 'monthly' || el.value === 'every_4_weeks' ? el.value : '';
      var fits = ((form.preview.upgrade.prepaid || {}).proposed || {})[up.rhythm];
      up.periods = fits == null ? '' : String(fits);
      up.choice = '';
    } else if (key === 'up-periods') up.periods = el.value;
    else if (key === 'up-choice') up.choice = el.value === 'extra' || el.value === 'lump' ? el.value : '';
    else if (key === 'up-merge') {
      up.merge = box && on;
      // An add-on that is its own membership ends with the change. Its box is ticked with this one when there is only one it can be.
      var merge = form.preview.upgrade.merge;
      var addOns = merge && merge.shape === 'membership' ? (form.preview.otherMemberships || []).filter(function (row) { return row.addOn && row.canEnd && !row.endsOn && (row.amountCents == null || row.amountCents === merge.addOnCents); }) : [];
      if (addOns.length === 1) form.ticks.end[addOns[0].membershipId] = up.merge;
    } else if (key === 'reason') form.reason = el.value;
    if (!done) return;
    if (key !== 'up-agreed' && JSON.stringify(typedProblem(form, ctx) ? [typedProblem(form, ctx), form.on, form.price, up.feeOther, up.periods] : askBody(form)) !== form.sent) recheck(ctx, false);
    else if (PICKS[key]) ctx.render();
  }

  var lastDesk = null;
  function mayTypeNow() { return mayType(lastDesk); }

  function html(ctx, who, desk) {
    lastDesk = desk || null;
    if (!desk) return '<p class="quiet">Loading the membership.</p>';
    var rows = desk.memberships || [];
    if (form && form.memberId !== who.id) form = null;
    if (form) form.student = who.first || '';
    if (drop && (drop.memberId !== who.id || !rows.some(function (row) { return row.id === drop.row.id && row.changeId === drop.row.changeId; }))) drop = null;
    if (!rows.length) return '<p class="quiet">No current membership.</p>';
    return rows.map(function (row) {
      if (!form || form.row.id !== row.id) return rowHtml(ctx, row);
      return form.step !== 'confirm' ? formHtml(ctx, desk) : upgrading() ? upgradeHtml(ctx, desk) : confirmHtml(ctx);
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
      // The owner's answer about a fee that is not paid. It names the fee that was on the screen.
      if (shown.unpaidFee && mine.ticks.fee === true) body.unpaidFee = { dueId: shown.unpaidFee.dueId, decision: 'stays_open' };
      if (shown.upgrade && mine.up) body.upgrade = choices(mine, true);
    } else body.preview = true;
    var upgrade = !!body.upgrade;
    mine.busy = true;
    mine.problem = '';
    ctx.render();
    ctx.api('/v1/memberships/' + encodeURIComponent(mine.row.id) + '/transfer', { method: 'POST', body: body }).then(function (res) {
      mine.busy = false;
      var got = res.ok && res.body ? res.body : null;
      if (got && !save && got.preview) {
        mine.asked = false;
        if (got.same) mine.problem = 'They already have this membership. Pick another one.' + (got.waitingChange ? ' To stop the change saved for ' + day(got.waitingChange.effectiveOn) + ', close this and use Cancel this change.' : '');
        else { mine.preview = got; mine.ticks = { end: {}, replace: false, shared: false }; mine.step = 'confirm'; mine.up = null; if (got.upgrade) startUpgrade(mine, got); }
      } else if (got && save && !got.preview) {
        if (form === mine) form = null;
        var ending = (got.ended || []).concat(got.willEnd || []).map(function (row) { return ' ' + (row.planName || 'The other membership') + ' ends on ' + day(row.endsOn) + '.'; }).join('');
        ctx.toast('ok', got.idempotent ? 'They already have this membership. Nothing was changed.'
          : upgrade && got.upgrade ? upgradeSaved(ctx, mine, got)
          : (got.waiting ? 'Saved. The membership and the price change on ' + day(got.effectiveOn) + '.' + ending + ' Nothing was charged.'
          : !got.billingFollowThrough ? 'Membership changed.' + ending + ' No payment schedule was updated, so check how this member pays.'
          : 'Membership changed.' + (got.nextBillOn ? ' The next payment is ' + ctx.money(got.amountCents) + ' on ' + day(got.nextBillOn) + '.' : '') + ending + ' Nothing was charged.'));
        ctx.memberChanged(mine.memberId);
      } else if (upgrade && !res.offline && res.status !== 503) {
        // A stop on an upgrade save. The step stays with the server's sentence, and the amounts are read again.
        mine.problem = said(res, 'That change was not saved. Try again.');
        if (res.body && res.body.error && res.body.error.code === 'promo_gone' && mine.up) { mine.up.promoId = ''; mine.up.keep = 0; }
        ctx.memberChanged(mine.memberId);
        recheck(ctx, true);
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
    else if (act === 'pc-back') { form.step = 'form'; form.problem = ''; form.checking = false; form.seq = (form.seq || 0) + 1; }
    else if (act === 'pc-lists') pull(ctx, el.getAttribute('data-old') === '1');
    else if (act === 'pc-next') {
      form.problem = !form.planId ? 'Pick the new membership.' : dayProblem(form.on, ctx.today)
        || (form.price.trim() && centsOf(form.price) === null ? 'Enter the agreed price like 120 or 120.50.' : '');
      if (!form.problem) { send(ctx, false); return true; }
    } else if (act === 'pc-save' && form.step === 'confirm') {
      var up = upgrading() ? form.up : null;
      // An upgrade is saved only with the yes of the family, on amounts the server has just answered.
      if (up && !(form.fresh && up.agreed && !form.checking)) return true;
      form.problem = up && form.preview.upgrade.merge && !up.merge ? 'Tick the box to put the two bills on one. Or go back.'
        : up && offCents(up) > 0 && !up.feeNote.trim() ? 'Name the promotion for the money off.'
        : up && form.preview.upgrade.prepaid && form.preview.upgrade.prepaid.canChoose && !(up.rhythm && periodsOf(up) !== null && up.choice) ? 'Choose how the rest of the prepaid year is counted and how the family pays.'
        : form.preview.waitingChange && !form.ticks.replace ? 'Tick the box to replace the change that is already saved. Or go back.'
        : form.preview.shared && !form.ticks.shared ? 'Tick the box to change it for every student named. Or go back.'
        : form.preview.unpaidFee && !form.ticks.fee ? 'Tick the box to leave the unpaid fee open. Or go back, and take it or close it first.' : '';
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
    if (upgrading()) { upChange(el, ctx, key, done); return true; }
    if (el.type === 'checkbox') {
      if (key === 'end') form.ticks.end[el.getAttribute('data-id')] = el.checked === true;
      else if (key === 'replace' || key === 'shared' || key === 'fee') form.ticks[key] = el.checked === true;
      return true;
    }
    if (key === 'planId') {
      // A Legacy plan takes the price box away for everybody but an owner, so the form is drawn again and a typed price is dropped.
      form.planId = el.value;
      if (done) { if (!mayTypeNow()) form.price = ''; ctx.render(); }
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
