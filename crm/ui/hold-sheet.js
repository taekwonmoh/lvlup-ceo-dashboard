/* Staff hold sheet. Preview math mirrors crm/src/hold-proration.ts. Nothing is charged. */
(function (root) {
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function addDays(iso, days) {
    var p = iso.split('-').map(Number);
    var dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }
  function addMonths(iso, months) {
    var p = iso.split('-').map(Number);
    var target = new Date(Date.UTC(p[0], p[1] - 1 + months, 1));
    var last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    var day = Math.min(p[2], last);
    return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), day)).toISOString().slice(0, 10);
  }
  function daysBetween(a, b) {
    var pa = a.split('-').map(Number);
    var pb = b.split('-').map(Number);
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
  }
  function inclusiveDays(start, end) {
    if (!start || !end || end < start) return 0;
    return daysBetween(start, end) + 1;
  }
  function cycleOf(raw) {
    var value = String(raw || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (value === 'every_4_weeks' || value === '4_week' || value === '4_weeks') return 'every_4_weeks';
    if (value === 'every_2_weeks' || value === '2_week' || value === '2_weeks') return 'every_2_weeks';
    if (value === 'prepaid' || value === 'prepaid_term' || value === 'fixed_term') return 'prepaid';
    if (value === 'every_6_months' || value === 'yearly') return value;
    return 'monthly';
  }
  function step(iso, cycle, dir) {
    if (cycle === 'every_4_weeks') return addDays(iso, 28 * dir);
    if (cycle === 'every_2_weeks') return addDays(iso, 14 * dir);
    if (cycle === 'prepaid') return iso;
    if (cycle === 'every_6_months') return addMonths(iso, 6 * dir);
    if (cycle === 'yearly') return addMonths(iso, 12 * dir);
    return addMonths(iso, dir);
  }
  function money(cents) {
    var n = Math.round(Number(cents) || 0);
    var sign = n < 0 ? '-' : '';
    var abs = Math.abs(n);
    return sign + '$' + (abs / 100).toFixed(2);
  }
  function netOf(amount, bps) {
    var list = Math.max(0, Math.round(amount) || 0);
    var off = Math.min(10000, Math.max(0, Math.round(bps) || 0));
    return Math.round(list * (10000 - off) / 10000);
  }
  function preview(input) {
    var cycle = cycleOf(input.cycle);
    // A price paid 6 or 12 months at a time always moves by the days on hold.
    var mode = input.billingMode === 'shift' || cycle === 'every_6_months' || cycle === 'yearly' ? 'shift' : 'keep_day_prorate';
    var indefinite = input.indefinite === true || !input.endOn;
    var startOn = input.startOn;
    var endOn = indefinite ? null : input.endOn;
    var holdDays = endOn ? inclusiveDays(startOn, endOn) : 0;
    var resumeOn = indefinite || !endOn ? null : addDays(endOn, 1);
    var net = netOf(input.amountCents, input.discountBps);
    var nextBefore = input.nextBillOn || null;
    var skipped = [];
    var nextAfter = nextBefore;
    if (mode === 'shift') {
      nextAfter = !nextBefore || indefinite ? null : startOn <= nextBefore ? addDays(nextBefore, holdDays) : nextBefore;
    } else if (nextBefore && cycle !== 'prepaid' && endOn) {
      var cursor = nextBefore;
      var guard = 0;
      while (guard < 8 && step(cursor, cycle, -1) < cursor && step(cursor, cycle, -1) >= startOn) {
        cursor = step(cursor, cycle, -1);
        guard += 1;
      }
      guard = 0;
      while (guard < 48) {
        if (cursor > endOn) { if (cursor >= nextBefore) nextAfter = cursor; break; }
        if (cursor >= startOn && cursor >= nextBefore) skipped.push(cursor);
        var next = step(cursor, cycle, 1);
        if (next <= cursor) break;
        cursor = next;
        guard += 1;
      }
      if (nextBefore > endOn) nextAfter = nextBefore;
    } else if (!endOn && nextBefore && nextBefore >= startOn && cycle !== 'prepaid') {
      skipped = [nextBefore];
      nextAfter = null;
    }
    var credit = 0;
    if (mode === 'keep_day_prorate' && input.applyCredit !== false && endOn && nextBefore && input.paidThroughOn && cycle !== 'prepaid') {
      var prev = step(nextBefore, cycle, -1);
      var cycleDays = daysBetween(prev, nextBefore);
      var paidEnd = input.paidThroughOn < addDays(nextBefore, -1) ? input.paidThroughOn : addDays(nextBefore, -1);
      if (cycleDays > 0 && paidEnd >= prev) {
        var a = startOn > prev ? startOn : prev;
        var b = endOn < paidEnd ? endOn : paidEnd;
        if (b >= a) credit = Math.round(net * (daysBetween(a, b) + 1) / cycleDays);
      }
    }
    var resumeCharge = 0;
    if (mode === 'keep_day_prorate' && resumeOn && nextAfter && resumeOn < nextAfter && cycle !== 'prepaid') {
      var len = daysBetween(step(nextAfter, cycle, -1), nextAfter);
      var gap = daysBetween(resumeOn, nextAfter);
      if (len > 0 && gap > 0) resumeCharge = Math.round(net * gap / len);
    }
    var extension = cycle === 'prepaid' && input.extendMembership !== false && !indefinite ? holdDays : 0;
    return {
      skippedCharges: skipped.map(function (on) { return { on: on, amountCents: net }; }),
      prorationCreditCents: credit,
      resumeProrationCents: resumeCharge,
      holdFeeCents: Math.max(0, Math.round(input.holdFeeCents || 0)),
      nextBillBefore: nextBefore,
      nextBillAfter: nextAfter,
      prepaidExtensionDays: extension,
      bookingsToRemoveCount: Math.max(0, Math.round(input.bookingsInWindow || 0)),
      holdDays: holdDays,
      indefinite: indefinite,
      billingMode: mode,
      netCycleCents: net,
      resumeOn: resumeOn,
      familyDiscountImpact: input.familyDiscountImpact || {
        payerStillActive: true,
        frozenChargeCleared: true,
        placesAfter: [],
      },
    };
  }
  function modeLabel(mode) {
    return mode === 'shift' ? 'Shift next billing date' : 'Keep original schedule & prorate';
  }
  function previewHtml(row) {
    var skipped = (row.skippedCharges || []).map(function (item) {
      return '<div><span>Skip ' + esc(item.on) + '</span><strong>' + esc(money(item.amountCents)) + '</strong></div>';
    }).join('') || '<div><span>Skipped charges</span><strong>None</strong></div>';
    var family = row.familyDiscountImpact || {};
    var familyLine = family.frozenChargeCleared
      ? 'Frozen charge cleared' + (family.payerStillActive ? '. Primary payer stays active.' : '.')
      : 'Family pricing unchanged.';
    return '<div class="hold-card hold-preview-card" id="hold-preview">' +
      '<h4>Live billing & proration</h4>' +
      '<div class="hold-lines">' + skipped +
      '<div><span>Credit for paid frozen days</span><strong>' + esc(money(row.prorationCreditCents)) + '</strong></div>' +
      '<div><span>Charge from resume to next bill</span><strong>' + esc(money(row.resumeProrationCents)) + '</strong></div>' +
      '<div><span>Monthly hold fee</span><strong>' + esc(money(row.holdFeeCents)) + '</strong></div>' +
      '<div><span>Next bill before</span><strong>' + esc(row.nextBillBefore || '—') + '</strong></div>' +
      '<div><span>Next bill after</span><strong>' + esc(row.nextBillAfter || (row.indefinite ? 'When the hold ends' : '—')) + '</strong></div>' +
      '<div><span>Prepaid extension</span><strong>' + esc(String(row.prepaidExtensionDays || 0)) + ' days</strong></div>' +
      '<div><span>Bookings to remove</span><strong>' + esc(String(row.bookingsToRemoveCount || 0)) + '</strong></div>' +
      '</div>' +
      '<p class="hold-note">' + esc(familyLine) + ' ' + esc(modeLabel(row.billingMode)) + '. Preview only. Nothing is charged.</p>' +
      '</div>';
  }
  function checked(on) { return on ? ' checked' : ''; }
  function sheetHtml(state) {
    var s = state || {};
    var previewRow = s.preview || preview(s);
    var status = s.active ? (
      '<div class="hold-status"><span class="hold-pill">' + esc(s.active.status === 'active' && s.active.startOn > (s.today || '') ? 'Scheduled' : 'On hold') + '</span>' +
      '<h3>' + esc(s.memberName || 'Member') + '</h3>' +
      '<p class="hold-note">' + esc(s.active.startOn || '') + (s.active.indefinite ? ' · Indefinite' : (' through ' + esc(s.active.endOn || ''))) +
      (s.active.reason ? ' · ' + esc(s.active.reason) : '') + '</p></div>'
    ) : '';
    return '<section class="hold-sheet" id="hold-sheet">' +
      '<div class="hold-brand"><img src="../../images/lvlup-logo.png" alt="LVLUP Martial Arts"><img src="../../images/goninja-logo.png" alt="Go Ninja"></div>' +
      status +
      '<div class="hold-card"><h3>Hold</h3>' +
      '<div class="hold-grid">' +
      '<label>Start date<input id="hold-start" type="date" value="' + esc(s.startOn || '') + '"></label>' +
      '<label>End date<input id="hold-end" type="date" value="' + esc(s.endOn || '') + '"' + (s.indefinite ? ' disabled' : '') + '></label>' +
      '</div>' +
      '<label class="hold-switch">Indefinite<input id="hold-indefinite" type="checkbox"' + checked(s.indefinite) + '></label>' +
      '<label>Billing mode<select id="hold-mode">' +
      '<option value="keep_day_prorate"' + (s.billingMode !== 'shift' ? ' selected' : '') + '>Keep original schedule & prorate</option>' +
      '<option value="shift"' + (s.billingMode === 'shift' ? ' selected' : '') + '>Shift next billing date</option>' +
      '</select></label>' +
      '<label>Monthly hold fee<input id="hold-fee" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(s.feeDollars == null ? '0.00' : s.feeDollars) + '"></label>' +
      '<label class="hold-switch">Apply credit<input id="hold-credit" type="checkbox"' + checked(s.applyCredit !== false) + '></label>' +
      '<label class="hold-switch">Extend membership<input id="hold-extend" type="checkbox"' + checked(s.extendMembership !== false) + '></label>' +
      '<label class="hold-switch">Remove bookings in freeze window<input id="hold-bookings" type="checkbox"' + checked(s.removeBookings !== false) + '></label>' +
      '<label>Reason / note<textarea id="hold-reason" maxlength="1000" placeholder="Family trip, injury, or a note for the desk">' + esc(s.reason || '') + '</textarea></label>' +
      '</div>' +
      previewHtml(previewRow) +
      '<div class="hold-actions">' +
      '<button type="button" class="primary" data-act="hold-save">Save hold</button>' +
      (s.active ? '<button type="button" class="ghost" data-act="hold-edit">Edit hold</button>' : '') +
      (s.active && s.active.startOn > (s.today || '') ? '<button type="button" class="ghost" data-act="hold-cancel-scheduled">Cancel scheduled hold</button>' : '') +
      (s.active ? '<button type="button" class="ghost" data-act="hold-resume">Resume early</button>' : '') +
      '</div>' +
      '<p class="hold-note">Writes stay off in this build. Saving previews the hold and does not charge a card or send a message.</p>' +
      '</section>';
  }
  function read(rootEl) {
    var box = rootEl || document;
    function val(id) {
      var el = box.querySelector ? box.querySelector('#' + id) : null;
      return el ? el.value : '';
    }
    function on(id) {
      var el = box.querySelector ? box.querySelector('#' + id) : null;
      return !!(el && el.checked);
    }
    var fee = Math.round((Number(val('hold-fee')) || 0) * 100);
    return {
      startOn: val('hold-start'),
      endOn: on('hold-indefinite') ? '' : val('hold-end'),
      indefinite: on('hold-indefinite'),
      billingMode: val('hold-mode') || 'keep_day_prorate',
      holdFeeCents: fee,
      applyCredit: on('hold-credit'),
      extendMembership: on('hold-extend'),
      removeBookingsInWindow: on('hold-bookings'),
      reason: val('hold-reason'),
    };
  }
  function statusHtml(hold, escFn) {
    var e = escFn || esc;
    if (!hold) return '';
    var when = hold.indefinite ? (e(hold.startOn || '') + ' · Indefinite') : (e(hold.startOn || '') + ' through ' + e(hold.endOn || ''));
    return '<article class="hold-member-card"><span class="hold-pill">On hold</span><h3>Membership hold</h3><p class="hold-note">' +
      when + (hold.reason ? ' · ' + e(hold.reason) : '') + '</p><p class="hold-note">Classes and check-in are paused unless the desk sets an override. Nothing is charged for this notice.</p></article>';
  }
  root.CrmHoldSheet = { preview: preview, money: money, sheetHtml: sheetHtml, previewHtml: previewHtml, read: read, statusHtml: statusHtml, esc: esc };
})(typeof globalThis !== 'undefined' ? globalThis : this);
