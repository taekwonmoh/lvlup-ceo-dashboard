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
    row.applyMembershipAccess = true;
    row.rosterOnlyNeedsActiveMembership = false;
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
    row.refundFeesOnCancel = false;
    row.refundFeesOnCancelEnabled = false;
    row.membersSeeWhoBooked = true;
    row.showBookingCountPublic = true;
    row.instructorDashboard = 'Show all bookings';
    row.autoCheckInAtStart = true;
    row.allowRecurringBookings = false;
    row.collectLeadDetailsFirst = true;
    row.requireDocumentSignature = false;
    row.deductSessionOnNoShow = false;
    row.leadStatusBooked = true;
    row.notifications = {
      channel: 'email',
      deliveryEnabled: false,
      confirmationAudience: 'To members only',
      cancellationCopy: false,
      reminderDayPrior: false,
      reminderHoursPrior: false,
      emailNoShows: false,
      noShowAfterMinutes: 10,
      releaseNoShowToWaitlist: false,
      chargeNoShowFee: false,
      chargeNoShowFeeEnabled: false,
      stopWaitlistAfterMinutes: 15,
      recurringCreateFailedEmail: false,
      whoReceives: 'Notify instructor',
      dashboardNewBookings: true,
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
    row.portal = {
      enabled: true,
      editProfile: true,
      visitors: true,
      showPayments: true,
      showCards: true,
      removePayment: false,
      removePaymentEnabled: false,
      updateRank: false,
      promotionCriteria: false,
      renew: true,
      addMembership: true,
      requestCancel: false,
      cancelMembership: false,
      manualPayments: false,
      manualPaymentsEnabled: false,
      assignOverduePayment: true,
      assignOverduePaymentEnabled: false,
      payBeforeScheduled: true,
      payBeforeScheduledEnabled: false,
      customizeInvoiceName: false,
      signupFamily: true,
      bookClassButton: true,
      hideOtherGender: false,
    };
    row.notices = {
      channel: 'email',
      deliveryEnabled: false,
      welcomeEmail: true,
      birthdayNotices: true,
      birthdayAudience: 'Active members',
      expiryWeekPrior: true,
      expirationNotification: true,
      dashboardBirthdays: true,
      absenceDashboard: '2 Weeks absence',
    };
    row.documents = {
      guardianForMinors: true,
      minorAge: 18,
      bothSignatures: false,
      emailContracts: true,
    };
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

  function cleanWhole(value, previous, max) {
    var n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    if (!Number.isFinite(n) || n < 0 || n > max || Math.round(n) !== n) return previous;
    return n;
  }

  var BOOKING_TOGGLES = {
    applyMembershipAccess: 1,
    rosterOnlyNeedsActiveMembership: 1,
    disableOverdueBookings: 1,
    allowMemberCancel: 1,
    limitFutureBooking: 1,
    allowBookAfterStart: 1,
    membersSeeWhoBooked: 1,
    showBookingCountPublic: 1,
    autoCheckInAtStart: 1,
    allowRecurringBookings: 1,
    collectLeadDetailsFirst: 1,
    requireDocumentSignature: 1,
    deductSessionOnNoShow: 1,
    leadStatusBooked: 1,
  };
  var NOTE_TOGGLES = {
    cancellationCopy: 1,
    reminderDayPrior: 1,
    reminderHoursPrior: 1,
    emailNoShows: 1,
    releaseNoShowToWaitlist: 1,
    recurringCreateFailedEmail: 1,
    dashboardNewBookings: 1,
  };
  var BOOKING_LOCKED = {
    requireCardOnFile: 'That row stays off while charges are off.',
    chargeLateCancelFee: 'A late-cancel fee stays off while charges are off.',
    refundFeesOnCancel: 'Refunds stay off while charges are off.',
    chargeNoShowFee: 'A no-show fee stays off while charges are off.',
  };

  function applyBooking(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    var type = action && action.type ? action.type : 'toggle';
    if (type === 'toggle' || type === 'email') {
      if (BOOKING_LOCKED[key]) return result(draft, true, BOOKING_LOCKED[key]);
      if (BOOKING_TOGGLES[key]) {
        next[key] = !next[key];
        return result(next, false, '');
      }
      if (NOTE_TOGGLES[key]) {
        next.notifications[key] = !next.notifications[key];
        next.notifications.channel = 'email';
        next.notifications.deliveryEnabled = false;
        return result(next, false, '');
      }
      return result(draft, true, '');
    }
    if (type === 'number') {
      if (key === 'cancelNoticeHours') next.cancelNoticeHours = cleanHours(action.value, next.cancelNoticeHours, false);
      else if (key === 'bookingCutoffHours') next.bookingCutoffHours = cleanHours(action.value, next.bookingCutoffHours, true);
      else if (key === 'noShowAfterMinutes') next.notifications.noShowAfterMinutes = cleanWhole(action.value, next.notifications.noShowAfterMinutes, 240);
      else if (key === 'stopWaitlistAfterMinutes') next.notifications.stopWaitlistAfterMinutes = cleanWhole(action.value, next.notifications.stopWaitlistAfterMinutes, 240);
      else return result(draft, true, '');
      next.notifications.channel = 'email';
      next.notifications.deliveryEnabled = false;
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
  var PORTAL_TOGGLES = {
    enabled: 1,
    editProfile: 1,
    visitors: 1,
    showPayments: 1,
    showCards: 1,
    updateRank: 1,
    promotionCriteria: 1,
    renew: 1,
    addMembership: 1,
    requestCancel: 1,
    cancelMembership: 1,
    customizeInvoiceName: 1,
    signupFamily: 1,
    bookClassButton: 1,
    hideOtherGender: 1,
  };
  var NOTICE_TOGGLES = {
    welcomeEmail: 1,
    birthdayNotices: 1,
    expiryWeekPrior: 1,
    expirationNotification: 1,
    dashboardBirthdays: 1,
  };
  var DOCUMENT_TOGGLES = {
    guardianForMinors: 1,
    bothSignatures: 1,
    emailContracts: 1,
  };
  var MEMBER_LOCKED = {
    autoAdjustFamilyPricing: 'That row stays off while charges are off.',
    rechargeAtCheckin: 'That row stays off while charges are off.',
    'portal.removePayment': 'Removing a payment method stays off while charges are off.',
    'portal.manualPayments': 'Manual payments stay off while charges are off.',
    'portal.assignOverduePayment': 'Assigning a payment method stays off while charges are off.',
    'portal.payBeforeScheduled': 'Paying early stays off while charges are off.',
  };

  function applyMembership(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    var scope = action && action.scope;
    var type = action && action.type ? action.type : 'toggle';
    var lockKey = scope ? scope + '.' + key : key;
    if (MEMBER_LOCKED[lockKey] || MEMBER_LOCKED[key]) {
      return result(draft, true, MEMBER_LOCKED[lockKey] || MEMBER_LOCKED[key]);
    }
    if (type === 'number' && key === 'minorAge') {
      next.documents.minorAge = cleanWhole(action.value, next.documents.minorAge, 21);
      return result(next, false, '');
    }
    if (type !== 'toggle') return result(draft, true, '');
    if (key === 'cancelReasons') return result(draft, true, 'Reorder and edit stay off while writes are off.');
    if (!scope && MEMBER_TOGGLES[key]) {
      next[key] = !next[key];
      return result(next, false, '');
    }
    if (scope === 'portal' && PORTAL_TOGGLES[key]) {
      next.portal[key] = !next.portal[key];
      return result(next, false, '');
    }
    if (scope === 'notices' && NOTICE_TOGGLES[key]) {
      next.notices[key] = !next.notices[key];
      next.notices.channel = 'email';
      next.notices.deliveryEnabled = false;
      return result(next, false, '');
    }
    if (scope === 'documents' && DOCUMENT_TOGGLES[key]) {
      next.documents[key] = !next.documents[key];
      return result(next, false, '');
    }
    return result(draft, true, '');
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
    return '<div class="chips school-strip admin-schools" role="group" aria-label="School">' + schools.map(function (school) {
      var on = school.id === id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="admin-school" data-id="' + esc(school.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(school.name) + '</button>';
    }).join('') + '</div>';
  }

  function yn(on, key, locked, scope) {
    var cls = 'gd-switch' + (on ? ' on' : '') + (locked ? ' is-locked' : '');
    var attrs = ' type="button" class="' + cls + '" data-key="' + esc(key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"';
    if (scope) attrs += ' data-scope="' + esc(scope) + '"';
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

  function measureField(id, key, value, label, unit, panel) {
    return '<div class="gd-measure"><span class="gd-measure-label">' + esc(label) + '</span><span class="gd-fields"><input id="' + id + '" class="gd-num" data-key="' + esc(key) + '" data-panel="' + esc(panel || 'booking') + '" inputmode="decimal" autocomplete="off" aria-label="' + esc(label) + '" value="' + esc(value) + '"><span class="gd-unit">' + esc(unit) + '</span></span></div>';
  }

  function choiceField(value, label) {
    return '<select class="gd-choice" aria-label="' + esc(label) + '" disabled title="This is the Waunakee value. Other choices are not in this preview."><option selected>' + esc(value) + '</option></select>';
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
    var notice = draft.allowMemberCancel ? measureField('gd-notice', 'cancelNoticeHours', draft.cancelNoticeHours, 'Required notice before appointment time', 'Hours', 'booking') : '';
    var notes = draft.notifications;
    var cancelHelp = 'Members can cancel their own bookings when this is on. Waunakee uses ' + draft.cancelNoticeHours + ' hours of notice. Class templates can still keep their own cutoff. The scheduler default is ' + draft.classTemplateCancelCutoffMin + ' minutes, and this page does not change it.';
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Booking settings</h2><div class="card gd-list">' +
      row('Apply membership access restrictions to bookings', 'On matches Waunakee. A booking follows the same membership access rules as the schedule.', yn(draft.applyMembershipAccess, 'applyMembershipAccess', false)) +
      row('Require an active membership for roster-only members', 'When on, a member whose access comes only from a directly assigned roster (with no active membership) can no longer self-book.', yn(draft.rosterOnlyNeedsActiveMembership, 'rosterOnlyNeedsActiveMembership', false)) +
      row('Disable member bookings for overdue payments', 'Off matches Waunakee. A past-due balance does not block a member from booking.', yn(draft.disableOverdueBookings, 'disableOverdueBookings', false)) +
      row('Require card-on-file for member bookings', 'Shown as YES, matching Waunakee. Stays off while charges are off, and it is not checked at booking.', yn(true, 'requireCardOnFile', true), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to cancel bookings', cancelHelp, yn(draft.allowMemberCancel, 'allowMemberCancel', false), { below: notice }) +
      row('Limit future booking period', 'Off matches Waunakee. There is no gym-wide cap on how far ahead a member can book. A class template can still open on its own schedule. This page does not change those templates.', yn(draft.limitFutureBooking, 'limitFutureBooking', false)) +
      row('Booking cutoff', 'Hours before the session begins. 0 matches Waunakee, so a member can book up until the start. A class template can still set its own close time.', '', { below: measureField('gd-cutoff', 'bookingCutoffHours', draft.bookingCutoffHours, 'Booking cutoff in hours', 'Hours', 'booking') }) +
      row('Allow bookings after session start time', 'Off matches Waunakee. A member cannot book once the session has started.', yn(draft.allowBookAfterStart, 'allowBookAfterStart', false)) +
      row('Charge a late-cancel fee', 'Shown as NO. Staff cancellations are never charged. A fee stays off while charges are off.', yn(false, 'chargeLateCancelFee', true), { locked: true, badge: 'Billing phase' }) +
      row('Refund bookings fees on cancellation', 'Shown as NO. This preview does not refund or charge a booking fee.', yn(false, 'refundFeesOnCancel', true), { locked: true, badge: 'Billing phase' }) +
      row('Members can see who already booked', 'On matches Waunakee. Names on a class list stay inside the member account.', yn(draft.membersSeeWhoBooked, 'membersSeeWhoBooked', false)) +
      row('Show number of bookings on public schedule sessions', 'On matches Waunakee. This preview does not publish a public schedule.', yn(draft.showBookingCountPublic, 'showBookingCountPublic', false)) +
      row('Show on instructor\'s dashboard', 'Waunakee shows every booking to the instructor.', choiceField(draft.instructorDashboard, 'Show on instructor dashboard')) +
      row('Automatically check-in bookings when class starts', 'On matches Waunakee. Check-in itself stays off in this preview.', yn(draft.autoCheckInAtStart, 'autoCheckInAtStart', false)) +
      row('Allow recurring bookings', 'Off matches Waunakee.', yn(draft.allowRecurringBookings, 'allowRecurringBookings', false)) +
      row('Collect lead details first', 'On matches Waunakee. A new lead is asked for details before the booking is kept.', yn(draft.collectLeadDetailsFirst, 'collectLeadDetailsFirst', false)) +
      row('Require document signature', 'Off matches Waunakee. A missing signature does not block a booking in this preview.', yn(draft.requireDocumentSignature, 'requireDocumentSignature', false)) +
      row('Deduct a session on booking no-show', 'Off matches Waunakee. A no-show does not reduce remaining sessions.', yn(draft.deductSessionOnNoShow, 'deductSessionOnNoShow', false)) +
      row('Change lead status to Booked when they book an appointment', 'On matches Waunakee. The preview does not write a live lead status.', yn(draft.leadStatusBooked, 'leadStatusBooked', false)) +
      '</div>' +
      '<h2>Booking notifications</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>Email and the staff dashboard only. Delivery stays off, so these switches do not send. Text reminders are not on this page.</p></div></div>' +
      row('Send a booking confirmation Email', 'Waunakee sends the confirmation to members only. Nothing is sent from this preview.', choiceField(notes.confirmationAudience, 'Booking confirmation audience')) +
      row('Receive copy of cancellation Emails', 'Off matches Waunakee. A cancellation copy is not sent.', yn(notes.cancellationCopy, 'cancellationCopy', false)) +
      row('Send Email reminder 1 day prior', 'Off matches Waunakee. Nothing is sent.', yn(notes.reminderDayPrior, 'reminderDayPrior', false)) +
      row('Send Email reminder hours prior', 'Off matches Waunakee. Nothing is sent.', yn(notes.reminderHoursPrior, 'reminderHoursPrior', false)) +
      row('Send Email to booking no-shows', 'Off matches Waunakee. Nothing is sent.', yn(notes.emailNoShows, 'emailNoShows', false)) +
      row('Consider bookings as no show after', 'Waunakee waits 10 minutes. This preview does not mark anyone absent.', '', { below: measureField('gd-noshow', 'noShowAfterMinutes', notes.noShowAfterMinutes, 'Minutes after the start', 'Minutes', 'booking') }) +
      row('Release no-show seat to waitlist', 'Off matches Waunakee. Uses the no-show delay above when a session has a waitlist.', yn(notes.releaseNoShowToWaitlist, 'releaseNoShowToWaitlist', false)) +
      row('Charge a no-show fee', 'Shown as NO. A no-show fee stays off while charges are off.', yn(false, 'chargeNoShowFee', true), { locked: true, badge: 'Billing phase' }) +
      row('Stop waitlist promotion after', 'Waunakee stops moving people up 15 minutes into the class. This applies only when the no-show seat release is on.', '', { below: measureField('gd-waitlist', 'stopWaitlistAfterMinutes', notes.stopWaitlistAfterMinutes, 'Minutes into the class', 'Minutes', 'booking') }) +
      row('Send email when recurring bookings fail to create', 'Off matches Waunakee. Nothing is sent.', yn(notes.recurringCreateFailedEmail, 'recurringCreateFailedEmail', false)) +
      row('Who receives booking email notification', 'Waunakee notifies the instructor. Nothing is sent from this preview.', choiceField(notes.whoReceives, 'Who receives booking email')) +
      row('Dashboard notifications for new bookings', 'On matches Waunakee. The staff desk can show a new booking. Nothing is sent.', yn(notes.dashboardNewBookings, 'dashboardNewBookings', false)) +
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
    var portal = draft.portal;
    var notices = draft.notices;
    var docs = draft.documents;
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Membership settings</h2><div class="card gd-list">' +
      row('Auto-adjust family pricing and discounts', 'Shown as YES, matching GymDesk on Dec 4, 2026. Belongs to the billing phase, so this preview does not change a family price.', yn(true, 'autoAdjustFamilyPricing', true), { locked: true, badge: 'Billing phase' }) +
      row('Membership expiration report', 'Weekly email of memberships expiring this week. Off matches GymDesk. Nothing is sent from this desk.', yn(draft.expirationReportEmail, 'expirationReportEmail', false), { below: expiringHtml(draft) }) +
      row('Membership staff notifications', 'New memberships, freezes, and cancellations. Off matches GymDesk. Nothing is sent.', yn(draft.staffNotifications, 'staffNotifications', false)) +
      row('Deduct bookings from remaining sessions', 'A booking reduces the remaining sessions on a membership. On matches GymDesk. This preview does not change live booking.', yn(draft.deductBookingsFromSessions, 'deductBookingsFromSessions', false)) +
      row('Allow members to recharge memberships during check-in', 'Shown as NO. Stays off while charges and check-in are off.', yn(false, 'rechargeAtCheckin', true), { locked: true, badge: 'Billing phase' }) +
      row('Count members with memberships as Active Members', 'Only a member with a non-trial membership counts as an Active Member. This is a counting rule. The Dec 4 list was scrolled past this row; the Nov 21 screen showed YES. Growth figures already on this desk stay as they are.', yn(draft.countMembershipsAsActive, 'countMembershipsAsActive', false)) +
      row('Require a cancellation reason', 'Off matches GymDesk. Staff and members are not required to pick a reason. The list below is ready for when that changes.', yn(draft.requireCancelReason, 'requireCancelReason', false)) +
      '</div>' +
      '<h2>Cancellation reasons</h2><div class="card gd-reasons-card">' + reasonsHtml(draft.cancelReasons) + '</div>' +
      '<h2>Member account</h2><div class="card gd-list">' +
      row('Enable Member Portal', 'On matches Waunakee. Families already open classes from the member portal.', yn(portal.enabled, 'enabled', false, 'portal')) +
      row('Allow members / visitors to edit their profile', 'On matches Waunakee.', yn(portal.editProfile, 'editProfile', false, 'portal')) +
      row('Visitors can access the member portal', 'On matches Waunakee.', yn(portal.visitors, 'visitors', false, 'portal')) +
      row('Show payments in member accounts', 'On matches Waunakee. This preview does not show a live balance.', yn(portal.showPayments, 'showPayments', false, 'portal')) +
      row('Show membership cards in member accounts', 'On matches Waunakee.', yn(portal.showCards, 'showCards', false, 'portal')) +
      row('Allow members to remove their payment method', 'Shown as NO. Stays off while charges are off.', yn(false, 'removePayment', true, 'portal'), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to update their rank / level', 'Off matches Waunakee.', yn(portal.updateRank, 'updateRank', false, 'portal')) +
      row('Show promotion criteria in member accounts', 'Off matches Waunakee.', yn(portal.promotionCriteria, 'promotionCriteria', false, 'portal')) +
      row('Allow members to renew their memberships', 'On matches Waunakee. Renewal does not charge from this preview.', yn(portal.renew, 'renew', false, 'portal')) +
      row('Allow members to add memberships to their profile', 'On matches Waunakee. Adding a membership does not charge from this preview.', yn(portal.addMembership, 'addMembership', false, 'portal')) +
      row('Allow members to request membership cancellation', 'Off matches Waunakee.', yn(portal.requestCancel, 'requestCancel', false, 'portal')) +
      row('Allow members to cancel their membership', 'Off matches Waunakee.', yn(portal.cancelMembership, 'cancelMembership', false, 'portal')) +
      row('Allow members / visitors to use manual payments', 'Shown as NO. Stays off while charges are off.', yn(false, 'manualPayments', true, 'portal'), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to assign new payment methods to existing overdue / scheduled payments', 'Shown as YES, matching Waunakee. Stays off while charges are off.', yn(true, 'assignOverduePayment', true, 'portal'), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to process payments before the scheduled date', 'Shown as YES, matching Waunakee. Stays off while charges are off.', yn(true, 'payBeforeScheduled', true, 'portal'), { locked: true, badge: 'Billing phase' }) +
      row('Customize name on invoices', 'Off matches Waunakee.', yn(portal.customizeInvoiceName, 'customizeInvoiceName', false, 'portal')) +
      row('Allow members to sign-up family members through their account', 'On matches Waunakee. Tiers in this preview are Standard, ADP, and Legacy.', yn(portal.signupFamily, 'signupFamily', false, 'portal')) +
      row('Show Book a Class quick action button', 'On matches Waunakee. Members book from the Classes tab.', yn(portal.bookClassButton, 'bookClassButton', false, 'portal')) +
      row('Hide Other gender option', 'Off matches Waunakee. The Other option stays available.', yn(portal.hideOtherGender, 'hideOtherGender', false, 'portal')) +
      '</div>' +
      '<h2>Member notifications</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>Email and the staff dashboard only. Delivery stays off, so these switches do not send.</p></div></div>' +
      row('Send Welcome Email to new signups', 'On matches Waunakee. Nothing is sent.', yn(notices.welcomeEmail, 'welcomeEmail', false, 'notices')) +
      row('Send Happy Birthday Notices', 'On matches Waunakee. Nothing is sent.', yn(notices.birthdayNotices, 'birthdayNotices', false, 'notices'), { below: '<div class="gd-measure"><span class="gd-measure-label">Send happy birthday to</span>' + choiceField(notices.birthdayAudience, 'Birthday notice audience') + '</div>' }) +
      row('Remind of membership expiry 1 week prior', 'On matches Waunakee. Nothing is sent.', yn(notices.expiryWeekPrior, 'expiryWeekPrior', false, 'notices')) +
      row('Membership expiration notification', 'On matches Waunakee. Nothing is sent.', yn(notices.expirationNotification, 'expirationNotification', false, 'notices')) +
      row('Show upcoming birthdays on the dashboard', 'On matches Waunakee. Sample names only.', yn(notices.dashboardBirthdays, 'dashboardBirthdays', false, 'notices')) +
      row('Absence dashboard notification', 'Waunakee shows a notice after 2 weeks without a check-in. Attendance tracking stays off in this preview.', choiceField(notices.absenceDashboard, 'Absence dashboard notification')) +
      '</div>' +
      '<p class="meta">A GymDesk row that mixes a new email with a text alert is not on this page.</p>' +
      '<h2>Documents</h2><div class="card gd-list">' +
      row('Require Guardian Signature for minors', 'On matches Waunakee.', yn(docs.guardianForMinors, 'guardianForMinors', false, 'documents')) +
      row('Minor age', 'Waunakee treats anyone under 18 as a minor.', '', { below: measureField('gd-minor-age', 'minorAge', docs.minorAge, 'Age', 'Years', 'membership') }) +
      row('Require both minor and guardian signatures', 'Off matches Waunakee.', yn(docs.bothSignatures, 'bothSignatures', false, 'documents')) +
      row('Email membership contracts for signature', 'On matches Waunakee. Delivery stays off, so a contract is not sent.', yn(docs.emailContracts, 'emailContracts', false, 'documents')) +
      '</div>' +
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
