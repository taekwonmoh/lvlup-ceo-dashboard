/* GymDesk-style booking and membership policy for the staff desk preview.
   Sample only. The Waunakee values from Dec 4, 2026 are the starting point
   for every school. Nothing here is stored, sent, or charged.
   crm/src/gymdesk-policy.ts mirrors the same document. */
(function (root) {
  var LOCATIONS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var NAMES = {
    waunakee: 'Waunakee',
    eastmad: 'East Madison',
    verona: 'Verona',
    deforest: 'DeForest',
    goninjaW: 'Go Ninja Waunakee',
    goninjaV: 'Go Ninja Verona',
  };
  var CANCEL_REASONS = [
    { id: 'moving', label: 'Moving/Relocation', noteRequired: false },
    { id: 'financial', label: 'Financial', noteRequired: false },
    { id: 'schedule', label: 'Schedule Conflict', noteRequired: false },
    { id: 'injury', label: 'Injury/Health', noteRequired: false },
    { id: 'interest', label: 'Lost Interest', noteRequired: false },
    { id: 'switched', label: 'Switched Gyms', noteRequired: false },
    { id: 'service', label: 'Dissatisfied with Service', noteRequired: false },
    { id: 'membership', label: 'Switching to another membership', noteRequired: false },
    { id: 'error', label: 'Entered in error', noteRequired: false },
    { id: 'other', label: 'Other', noteRequired: true },
  ];
  var EXPIRING_WEEK = 'Nov 30–Dec 6, 2026';
  var EXPIRING = {
    waunakee: [
      { name: 'Rowan Sample', plan: 'Standard', through: '2026-12-06' },
      { name: 'Jules Sample', plan: 'ADP', through: '2026-12-05' },
      { name: 'Noah Sample', plan: 'Legacy', through: '2026-12-04' },
    ],
    eastmad: [
      { name: 'Remy Sample', plan: 'Standard', through: '2026-12-06' },
      { name: 'Sloane Sample', plan: 'ADP', through: '2026-12-05' },
      { name: 'Eden Sample', plan: 'Legacy', through: '2026-12-04' },
    ],
    verona: [
      { name: 'Micah Sample', plan: 'Standard', through: '2026-12-05' },
      { name: 'Logan Sample', plan: 'ADP', through: '2026-12-06' },
      { name: 'Ari Sample', plan: 'Legacy', through: '2026-12-04' },
    ],
    deforest: [
      { name: 'Wynn Sample', plan: 'Standard', through: '2026-12-06' },
      { name: 'Sage Sample', plan: 'ADP', through: '2026-12-05' },
      { name: 'Reese Sample', plan: 'Legacy', through: '2026-12-04' },
    ],
    goninjaW: [
      { name: 'Indy Sample', plan: 'Movement', through: '2026-12-06' },
      { name: 'Noor Sample', plan: 'Movement', through: '2026-12-05' },
      { name: 'Shay Sample', plan: 'Movement', through: '2026-12-04' },
    ],
    goninjaV: [
      { name: 'Tatum Sample', plan: 'Movement', through: '2026-12-06' },
      { name: 'Lennox Sample', plan: 'Movement', through: '2026-12-05' },
      { name: 'Emery Sample', plan: 'Movement', through: '2026-12-04' },
    ],
  };
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function known(id) { return LOCATIONS.indexOf(id) >= 0; }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function stamp(id) {
    return {
      locationId: id,
      schoolName: NAMES[id],
      sample: true,
      source: 'gymdesk-waunakee-2026-12-04',
      charged: false,
      sent: false,
      persisted: false,
      live: false,
    };
  }

  function bookingSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.unconfirmedRow = {
      confirmed: false,
      fragment: 'active membership) can no longer self-book.',
    };
    row.disableOverdueBookings = false;
    row.requireCardOnFile = true;
    row.requireCardOnFileEnabled = false;
    row.allowMemberCancel = true;
    row.cancelNoticeHours = 0.2;
    row.classTemplateCancelCutoffMin = 120;
    row.limitFutureBooking = false;
    row.bookingCutoffHours = 0;
    row.allowBookAfterStart = false;
    row.chargeLateCancelFee = false;
    row.chargeLateCancelFeeEnabled = false;
    row.notifications = {
      channel: 'email',
      bookingConfirmation: true,
      classReminder: true,
      deliveryEnabled: false,
    };
    return row;
  }

  function membershipSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.autoAdjustFamilyPricing = true;
    row.autoAdjustFamilyPricingEnabled = false;
    row.expirationReportEmail = false;
    row.staffNotifications = false;
    row.deductBookingsFromSessions = true;
    row.rechargeAtCheckin = false;
    row.rechargeAtCheckinEnabled = false;
    row.countMembershipsAsActive = true;
    row.requireCancelReason = false;
    row.cancelReasons = clone(CANCEL_REASONS);
    row.expiringWeekLabel = EXPIRING_WEEK;
    row.expiringThisWeek = clone(EXPIRING[id]);
    return row;
  }

  function canonical(id) {
    var booking = bookingSettings(id);
    var membership = membershipSettings(id);
    if (!booking || !membership) return null;
    return { booking: booking, membership: membership };
  }

  function result(draft, locked, note) {
    return {
      draft: draft,
      locked: !!locked,
      note: note || '',
      persisted: false,
      charged: false,
      sent: false,
    };
  }

  function cleanHours(value, previous, integer) {
    var n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    if (!Number.isFinite(n) || n < 0 || n > 168) return previous;
    if (integer && Math.round(n) !== n) return previous;
    return integer ? n : Math.round(n * 10) / 10;
  }

  var BOOKING_TOGGLES = {
    disableOverdueBookings: 1,
    allowMemberCancel: 1,
    limitFutureBooking: 1,
    allowBookAfterStart: 1,
  };

  function applyBooking(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    if (!action || action.type === 'toggle') {
      if (key === 'requireCardOnFile' || key === 'chargeLateCancelFee') {
        return result(draft, true, 'That row stays off while charges are off.');
      }
      if (!BOOKING_TOGGLES[key]) return result(draft, true, '');
      next[key] = !next[key];
      return result(next, false, '');
    }
    if (action.type === 'email') {
      if (key !== 'bookingConfirmation' && key !== 'classReminder') return result(draft, true, '');
      next.notifications[key] = !next.notifications[key];
      next.notifications.channel = 'email';
      next.notifications.deliveryEnabled = false;
      return result(next, false, '');
    }
    if (action.type === 'number') {
      if (key === 'cancelNoticeHours') next.cancelNoticeHours = cleanHours(action.value, next.cancelNoticeHours, false);
      else if (key === 'bookingCutoffHours') next.bookingCutoffHours = cleanHours(action.value, next.bookingCutoffHours, true);
      else return result(draft, true, '');
      return result(next, false, '');
    }
    return result(draft, true, '');
  }

  var MEMBER_TOGGLES = {
    expirationReportEmail: 1,
    staffNotifications: 1,
    deductBookingsFromSessions: 1,
    countMembershipsAsActive: 1,
    requireCancelReason: 1,
  };

  function applyMembership(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    if (!action || action.type !== 'toggle') return result(draft, true, '');
    if (key === 'autoAdjustFamilyPricing' || key === 'rechargeAtCheckin') {
      return result(draft, true, 'That row stays off while charges are off.');
    }
    if (key === 'cancelReasons') return result(draft, true, 'Reorder and edit stay off while writes are off.');
    if (!MEMBER_TOGGLES[key]) return result(draft, true, '');
    next[key] = !next[key];
    return result(next, false, '');
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pretty(iso) {
    var parts = String(iso || '').split('-');
    if (parts.length !== 3) return String(iso || '');
    return MONTHS[Number(parts[1]) - 1] + ' ' + Number(parts[2]) + ', ' + parts[0];
  }

  function schoolsOf(opts) {
    if (opts.schools && opts.schools.length) return opts.schools;
    return LOCATIONS.map(function (id) { return { id: id, name: NAMES[id] }; });
  }

  function chips(schools, id) {
    return '<div class="chips school-strip" role="group" aria-label="School">' + schools.map(function (school) {
      var on = school.id === id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="admin-school" data-id="' + esc(school.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(school.name) + '</button>';
    }).join('') + '</div>';
  }

  function yn(on, key, locked) {
    var cls = 'gd-switch' + (on ? ' on' : '') + (locked ? ' is-locked' : '');
    var attrs = ' type="button" class="' + cls + '" data-key="' + esc(key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"';
    if (locked) attrs += ' disabled aria-disabled="true"';
    else attrs += ' data-act="gd-toggle"';
    return '<button' + attrs + '><span class="gd-knob" aria-hidden="true"></span><span class="gd-yn">' + (on ? 'YES' : 'NO') + '</span></button>';
  }

  function emailSwitch(on, key) {
    var cls = 'gd-switch' + (on ? ' on' : '');
    return '<button type="button" class="' + cls + '" data-act="gd-email" data-key="' + esc(key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"><span class="gd-knob" aria-hidden="true"></span><span class="gd-yn">' + (on ? 'YES' : 'NO') + '</span></button>';
  }

  function row(title, help, control, extra) {
    extra = extra || {};
    var cls = 'gd-row' + (extra.locked ? ' is-locked' : '') + (extra.plain ? ' is-plain' : '');
    var badge = extra.badge ? ' <span class="badge">' + esc(extra.badge) + '</span>' : '';
    return '<div class="' + cls + '"><div class="gd-copy"><h3>' + esc(title) + badge + '</h3><p>' + esc(help) + '</p>' + (extra.below || '') + '</div>' + (control || '') + '</div>';
  }

  function hoursField(id, value, label) {
    return '<div class="gd-measure"><span class="gd-measure-label">' + esc(label) + '</span><span class="gd-fields"><input id="' + id + '" inputmode="decimal" autocomplete="off" aria-label="' + esc(label) + '" value="' + esc(value) + '"><span class="gd-unit">Hours</span></span></div>';
  }

  function intro(name) {
    return '<p class="lede">Sample policy for ' + esc(name) + '. Every school starts from the Waunakee GymDesk values captured Dec 4, 2026. Nothing is saved, sent, or charged.</p>';
  }

  function saveBar() {
    return '<button type="button" class="big primary gd-save" disabled title="Enable writes to save. Nothing is stored while ADMIN_SETTINGS_WRITE_ENABLED=0.">Save changes</button>' +
      '<p class="meta gd-save-note">Save stays off while admin settings writes are off. Changes on this page stay in the preview only.</p>';
  }

  function useDraft(settings, draft) {
    if (draft && draft.locationId === settings.locationId) return draft;
    return settings;
  }

  function schoolChipsHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    return chips(schoolsOf(opts), id);
  }

  function bookingsHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(bookingSettings(id), opts.draft);
    var notice = draft.allowMemberCancel ? hoursField('gd-notice', draft.cancelNoticeHours, 'Required notice before appointment time') : '';
    var cancelHelp = 'Members can cancel their own bookings when this is on. Waunakee uses ' + draft.cancelNoticeHours + ' hours of notice. Class templates can still keep their own cutoff. The scheduler default is ' + draft.classTemplateCancelCutoffMin + ' minutes, and this page does not change it.';
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Booking settings</h2><div class="card gd-list">' +
      row('Label still being confirmed', 'The top Booking Settings row was cut off. The visible text ends with “' + draft.unconfirmedRow.fragment + '” This is not a setting until the full label is confirmed.', '', { badge: 'Unconfirmed', plain: true }) +
      row('Disable member bookings for overdue payments', 'Off matches Waunakee. A past-due balance does not block a member from booking.', yn(draft.disableOverdueBookings, 'disableOverdueBookings', false)) +
      row('Require card-on-file for member bookings', 'Shown as YES, matching Waunakee. Stays off while charges are off, and it is not checked at booking.', yn(true, 'requireCardOnFile', true), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to cancel bookings', cancelHelp, yn(draft.allowMemberCancel, 'allowMemberCancel', false), { below: notice }) +
      row('Limit future booking period', 'Off matches Waunakee. There is no gym-wide cap on how far ahead a member can book. A class template can still open on its own schedule. This page does not change those templates.', yn(draft.limitFutureBooking, 'limitFutureBooking', false)) +
      row('Booking cutoff', 'Hours before the session begins. 0 matches Waunakee, so a member can book up until the start. A class template can still set its own close time.', '', { below: hoursField('gd-cutoff', draft.bookingCutoffHours, 'Booking cutoff in hours') }) +
      row('Allow bookings after session start time', 'Off matches Waunakee. A member cannot book once the session has started.', yn(draft.allowBookAfterStart, 'allowBookAfterStart', false)) +
      row('Charge a late-cancel fee', 'Shown as NO. Staff cancellations are never charged. A fee stays off while charges are off.', yn(false, 'chargeLateCancelFee', true), { locked: true, badge: 'Billing phase' }) +
      '</div>' +
      '<h2>Booking notifications</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>Email only. Delivery stays off, so these switches do not send.</p></div></div>' +
      row('Booking confirmation', 'Email when a booking is confirmed. This does not send.', emailSwitch(draft.notifications.bookingConfirmation, 'bookingConfirmation')) +
      row('Class reminder', 'Email before class. This does not send.', emailSwitch(draft.notifications.classReminder, 'classReminder')) +
      '</div>' +
      '<p class="gd-later">Booking widget and custom booking forms are not in this phase. Members book classes from the member portal.</p>' +
      saveBar();
    return '<section class="admin-section gd-settings" data-panel="bookings" data-school="' + esc(id) + '">' + body + '</section>';
  }

  function expiringHtml(draft) {
    var items = (draft.expiringThisWeek || []).map(function (rowItem) {
      return '<li><strong>' + esc(rowItem.name) + '</strong><span>' + esc(rowItem.plan) + ' · through ' + esc(pretty(rowItem.through)) + '</span></li>';
    }).join('');
    return '<div class="gd-expiring"><h3>Expiring this week</h3><p class="meta">Sample rows for the week of ' + esc(draft.expiringWeekLabel) + '. Not live members. The weekly email is off, so this list stays on the staff desk.</p><ul>' + items + '</ul></div>';
  }

  function reasonsHtml(reasons) {
    var items = (reasons || []).map(function (reason) {
      var badge = reason.noteRequired ? '<span class="badge">Note required</span>' : '';
      return '<li><button type="button" class="gd-grip" disabled title="Enable writes to reorder" aria-label="Reorder ' + esc(reason.label) + '">⋮⋮</button><span class="gd-reason">' + esc(reason.label) + '</span>' + badge +
        '<span class="gd-actions"><button type="button" class="textbtn" disabled title="Enable writes to edit">Edit</button>' +
        '<button type="button" class="textbtn" disabled title="Enable writes to remove">Remove</button></span></li>';
    }).join('');
    return '<ol class="gd-reasons">' + items + '</ol><p class="meta">Reorder and edit stay off while writes are off. The list matches GymDesk on Dec 4, 2026.</p>';
  }

  function membershipHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(membershipSettings(id), opts.draft);
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Membership settings</h2><div class="card gd-list">' +
      row('Auto-adjust family pricing and discounts', 'Shown as YES, matching GymDesk on Dec 4, 2026. Belongs to the billing phase, so this preview does not change a family price.', yn(true, 'autoAdjustFamilyPricing', true), { locked: true, badge: 'Billing phase' }) +
      row('Membership expiration report', 'Weekly email of memberships expiring this week. Off matches GymDesk. Nothing is sent from this desk.', yn(draft.expirationReportEmail, 'expirationReportEmail', false), { below: expiringHtml(draft) }) +
      row('Membership staff notifications', 'New memberships, freezes, and cancellations. Off matches GymDesk. Nothing is sent.', yn(draft.staffNotifications, 'staffNotifications', false)) +
      row('Deduct bookings from remaining sessions', 'A booking reduces the remaining sessions on a membership. On matches GymDesk. This preview does not change live booking.', yn(draft.deductBookingsFromSessions, 'deductBookingsFromSessions', false)) +
      row('Allow members to recharge memberships during check-in', 'Shown as NO. Stays off while charges and check-in are off.', yn(false, 'rechargeAtCheckin', true), { locked: true, badge: 'Billing phase' }) +
      row('Count members with memberships as Active Members', 'Only a member with a non-trial membership counts as an Active Member. This is a counting rule. Growth figures already on this desk stay as they are.', yn(draft.countMembershipsAsActive, 'countMembershipsAsActive', false)) +
      row('Require a cancellation reason', 'Off matches GymDesk. Staff and members are not required to pick a reason. The list below is ready for when that changes.', yn(draft.requireCancelReason, 'requireCancelReason', false)) +
      '</div>' +
      '<h2>Cancellation reasons</h2><div class="card gd-reasons-card">' + reasonsHtml(draft.cancelReasons) + '</div>' +
      saveBar();
    return '<section class="admin-section gd-settings" data-panel="membership" data-school="' + esc(id) + '">' + body + '</section>';
  }

  var api = {
    LOCATIONS: LOCATIONS,
    bookingSettings: bookingSettings,
    membershipSettings: membershipSettings,
    canonical: canonical,
    applyBooking: applyBooking,
    applyMembership: applyMembership,
    schoolChipsHtml: schoolChipsHtml,
    bookingsHtml: bookingsHtml,
    membershipHtml: membershipHtml,
  };
  root.CrmGymdeskSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
