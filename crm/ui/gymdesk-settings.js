/* GymDesk-style settings for the staff desk preview.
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
  var ACQUISITION_SOURCES = [
    { id: 'search', label: 'Search engine (Google, Bing, etc)' },
    { id: 'maps', label: 'Google Maps search' },
    { id: 'referral', label: 'Referral' },
    { id: 'social', label: 'Social Media' },
    { id: 'communities', label: 'Online communities / forums' },
    { id: 'online-ad', label: 'Online advertisement' },
    { id: 'offline-ad', label: 'Offline advertisement' },
    { id: 'storefront', label: 'Noticed the physical location' },
    { id: 'website', label: 'Website' },
    { id: 'event', label: 'Event' },
    { id: 'school', label: 'School' },
    { id: 'other', label: 'Other' },
    { id: 'milo', label: 'Milo Chat' },
    { id: 'meta', label: 'Ad - Meta' },
    { id: 'google', label: 'Ad - Google' },
    { id: 'mailer', label: 'Mailer QR' },
    { id: 'walkin', label: 'Walk-in / Phone' },
    { id: 'party', label: 'Birthday Party Guest' },
  ];
  var LEAD_STATUSES = ['Contact Later', 'Cold'];
  var RETRY_SCHEDULE = [
    { type: 'Auto Payments', afterDays: 1 },
    { type: 'Auto Payments', afterDays: 4 },
    { type: 'Auto Payments', afterDays: 7 },
  ];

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
    row.cancelNoticeUnit = 'hours';
    row.cancelNoticeValue = 0.2;
    row.classTemplateCancelCutoffMin = 120;
    row.limitFutureBooking = false;
    row.daysInAdvance = 14;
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
    applySchoolBookingParity(id, row);
    return row;
  }

  function applySchoolBookingParity(id, row) {
    if (id === 'verona' || id === 'deforest') {
      row.disableOverdueBookings = true;
      row.bookingCutoffHours = null;
      row.allowBookAfterStart = true;
    }
    if (id === 'eastmad') {
      row.disableOverdueBookings = true;
      row.allowBookAfterStart = true;
      row.membersSeeWhoBooked = false;
    }
    if (id === 'goninjaW' || id === 'goninjaV') {
      row.applyMembershipAccess = false;
      row.disableOverdueBookings = false;
      row.allowMemberCancel = false;
      row.cancelNoticeHours = 72;
      row.cancelNoticeUnit = 'days';
      row.cancelNoticeValue = 3;
      row.daysInAdvance = null;
      row.bookingCutoffHours = 0;
      row.allowBookAfterStart = true;
      row.requireDocumentSignature = true;
      row.notifications.confirmationAudience = 'To everyone';
    }
    if (id === 'goninjaW') {
      row.requireCardOnFile = true;
      row.membersSeeWhoBooked = false;
      row.showBookingCountPublic = true;
      row.autoCheckInAtStart = false;
      row.allowRecurringBookings = true;
      row.notifications.reminderDayPrior = true;
    }
    if (id === 'goninjaV') {
      row.requireCardOnFile = false;
      row.membersSeeWhoBooked = true;
      row.showBookingCountPublic = false;
      row.autoCheckInAtStart = true;
      row.allowRecurringBookings = false;
      row.notifications.reminderDayPrior = false;
    }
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

  function attendanceSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.enableTracking = true;
    row.showRecentCheckins = true;
    row.nameSearch = true;
    row.checkoutDuration = false;
    row.logoutFrontDesk = false;
    row.managersUnscheduled = true;
    row.membersEditCode = true;
    row.codeDigits = 4;
    row.checkinSound = false;
    row.trackingWithoutSchedule = false;
    row.promotionOnCheckin = false;
    row.requireActiveMembership = true;
    row.rosterOnlyNeedsMembership = false;
    row.onlineCheckin = false;
    row.requireCardOnFile = false;
    row.requireCardOnFileEnabled = false;
    row.requireDocumentSignature = false;
    row.disableOverdue = 'No';
    row.requireBooking = false;
    row.otherGyms = false;
    row.failedCheckinEmail = true;
    row.showLeadsInSearch = true;
    row.frozenCheckin = false;
    row.onlyBeforeStart = false;
    row.firstPaymentRequired = false;
    row.multipleSessions = true;
    row.autoFirstSession = false;
    row.checkinWindow = 'Unlimited';
    row.checkinAfterStart = 'Always';
    row.unconfirmedSignups = false;
    row.showWaiver = false;
    row.checkinMethod = 'Barcode';
    row.showMembershipOnCard = false;
    row.deliveryEnabled = false;
    return row;
  }

  function billingSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.controlsEnabled = false;
    row.retryFailedPayments = true;
    row.retrySchedule = clone(RETRY_SCHEDULE);
    row.lateFeeGraceDays = 5;
    row.showInvoiceNumber = false;
    row.cardFeePercent = 2.9;
    row.bankDebitFeePercent = 0.8;
    row.emailInvoicesByDefault = false;
    row.receiptEmails = true;
    row.failedOverdueEmails = true;
    row.scheduledPaymentReminders = false;
    row.autopayTime = '6:00am';
    row.manualInvoiceTime = '6:00am';
    row.markManualPaidOnDue = false;
    row.defaultPaymentDay = false;
    row.discountsOnProrated = true;
    row.dailyPaymentReport = true;
    row.deliveryEnabled = false;
    return row;
  }

  function leadSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.sources = clone(ACQUISITION_SOURCES);
    row.requireSource = false;
    row.statuses = LEAD_STATUSES.slice();
    row.customField = {
      label: 'Which program would you like to learn more about?',
      fieldType: 'Dropdown',
      optionCount: 5,
      optionsCaptured: false,
      useFor: 'Leads',
    };
    return row;
  }

  function shopSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.lowInventoryEmail = true;
    row.lowInventoryThreshold = 2;
    row.showProductImages = true;
    row.openCartPopup = true;
    row.onlineShopActive = true;
    row.pickup = true;
    row.shipping = false;
    row.internationalOrders = false;
    row.saleEmail = true;
    row.deliveryEnabled = false;
    return row;
  }

  function emailSettings(id) {
    if (!known(id)) return null;
    var row = stamp(id);
    row.sendingActive = true;
    row.directReplies = true;
    row.trackOpens = false;
    row.bccAddress = '';
    row.automationCopies = false;
    row.memberNotificationTime = '9:00am';
    row.bookingNotificationTime = '8:00am';
    row.billingNotificationTime = '8:00am';
    row.welcomeEmail = true;
    row.birthdayNotices = true;
    row.birthdayAudience = 'Active members';
    row.expiryWeekPrior = true;
    row.expirationNotification = true;
    row.design = {
      header: 'Dark Header',
      nameAndLogo: 'Show both',
      alignment: 'Center aligned',
    };
    row.deliveryEnabled = false;
    return row;
  }

  function canonical(id) {
    var booking = bookingSettings(id);
    var membership = membershipSettings(id);
    var attendance = attendanceSettings(id);
    var billing = billingSettings(id);
    var leads = leadSettings(id);
    var shop = shopSettings(id);
    var email = emailSettings(id);
    if (!booking || !membership || !attendance || !billing || !leads || !shop || !email) return null;
    return {
      booking: booking,
      membership: membership,
      attendance: attendance,
      billing: billing,
      leads: leads,
      shop: shop,
      email: email,
    };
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
    if (!Number.isFinite(n) || n < 0 || n > 720) return previous;
    if (integer && Math.round(n) !== n) return previous;
    return integer ? n : Math.round(n * 10) / 10;
  }

  function cleanCutoff(value, previous) {
    if (value == null || String(value).trim() === '') return null;
    return cleanHours(value, previous == null ? 0 : previous, true);
  }

  function cleanDays(value, previous) {
    if (value == null || String(value).trim() === '') return null;
    return cleanWhole(value, previous == null ? 0 : previous, 365);
  }

  function cleanWhole(value, previous, max) {
    var n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    if (!Number.isFinite(n) || n < 0 || n > max || Math.round(n) !== n) return previous;
    return n;
  }

  function cleanSpan(value, previous, min, max) {
    var n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    if (!Number.isFinite(n) || n < min || n > max || Math.round(n) !== n) return previous;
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
    if (type === 'choice' && key === 'cancelNoticeUnit') {
      var chosen = String(action.value) === 'days' ? 'days' : 'hours';
      var currentHours = Number(next.cancelNoticeHours) || 0;
      next.cancelNoticeUnit = chosen;
      next.cancelNoticeValue = chosen === 'days' ? Math.round((currentHours / 24) * 10) / 10 : currentHours;
      next.cancelNoticeHours = chosen === 'days' ? next.cancelNoticeValue * 24 : next.cancelNoticeValue;
      return result(next, false, '');
    }
    if (type === 'number') {
      if (key === 'cancelNoticeHours' || key === 'cancelNoticeValue') {
        var unit = next.cancelNoticeUnit === 'days' ? 'days' : 'hours';
        var noticeVal = cleanHours(action.value, next.cancelNoticeValue == null ? next.cancelNoticeHours : next.cancelNoticeValue, unit === 'days');
        next.cancelNoticeUnit = unit;
        next.cancelNoticeValue = noticeVal;
        next.cancelNoticeHours = unit === 'days' ? noticeVal * 24 : noticeVal;
      }
      else if (key === 'cancelNoticeUnit') {
        var nextUnit = String(action.value) === 'days' ? 'days' : 'hours';
        var hoursNow = Number(next.cancelNoticeHours) || 0;
        next.cancelNoticeUnit = nextUnit;
        next.cancelNoticeValue = nextUnit === 'days' ? Math.round((hoursNow / 24) * 10) / 10 : hoursNow;
        next.cancelNoticeHours = nextUnit === 'days' ? next.cancelNoticeValue * 24 : next.cancelNoticeValue;
      }
      else if (key === 'daysInAdvance') next.daysInAdvance = cleanDays(action.value, next.daysInAdvance);
      else if (key === 'bookingCutoffHours') next.bookingCutoffHours = cleanCutoff(action.value, next.bookingCutoffHours);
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

  var ATTENDANCE_TOGGLES = {
    enableTracking: 1, showRecentCheckins: 1, nameSearch: 1, checkoutDuration: 1, logoutFrontDesk: 1,
    managersUnscheduled: 1, membersEditCode: 1, checkinSound: 1, trackingWithoutSchedule: 1,
    promotionOnCheckin: 1, requireActiveMembership: 1, rosterOnlyNeedsMembership: 1, onlineCheckin: 1,
    requireDocumentSignature: 1, requireBooking: 1, otherGyms: 1, failedCheckinEmail: 1,
    showLeadsInSearch: 1, frozenCheckin: 1, onlyBeforeStart: 1, firstPaymentRequired: 1,
    multipleSessions: 1, autoFirstSession: 1, unconfirmedSignups: 1, showWaiver: 1, showMembershipOnCard: 1,
  };

  function applyAttendance(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    var type = action && action.type ? action.type : 'toggle';
    if (key === 'requireCardOnFile') return result(draft, true, 'That row stays off while charges are off.');
    if (type === 'number' && key === 'codeDigits') {
      next.codeDigits = cleanSpan(action.value, next.codeDigits, 1, 12);
      next.deliveryEnabled = false;
      return result(next, false, '');
    }
    if (type !== 'toggle' || !ATTENDANCE_TOGGLES[key]) return result(draft, true, '');
    next[key] = !next[key];
    next.deliveryEnabled = false;
    next.sent = false;
    return result(next, false, '');
  }

  function applyBilling(draft) {
    return result(draft, true, 'That row stays off while charges are off.');
  }

  function applyLeads(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    if (key === 'sources' || key === 'statuses' || key === 'customField') {
      return result(draft, true, 'Reorder and edit stay off while writes are off.');
    }
    if (key !== 'requireSource') return result(draft, true, '');
    next.requireSource = !next.requireSource;
    return result(next, false, '');
  }

  var SHOP_TOGGLES = {
    lowInventoryEmail: 1, showProductImages: 1, openCartPopup: 1, onlineShopActive: 1,
    pickup: 1, shipping: 1, internationalOrders: 1, saleEmail: 1,
  };

  function applyShop(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    var type = action && action.type ? action.type : 'toggle';
    if (type === 'number' && key === 'lowInventoryThreshold') {
      next.lowInventoryThreshold = cleanSpan(action.value, next.lowInventoryThreshold, 0, 99);
      next.deliveryEnabled = false;
      return result(next, false, '');
    }
    if (type !== 'toggle' || !SHOP_TOGGLES[key]) return result(draft, true, '');
    next[key] = !next[key];
    next.deliveryEnabled = false;
    next.sent = false;
    return result(next, false, '');
  }

  var EMAIL_TOGGLES = { sendingActive: 1, directReplies: 1, trackOpens: 1, automationCopies: 1 };
  var EMAIL_ON_MEMBERSHIP = { welcomeEmail: 1, birthdayNotices: 1, expiryWeekPrior: 1, expirationNotification: 1 };

  function applyEmail(draft, action) {
    var next = clone(draft);
    var key = action && action.key;
    if (key === 'bookingConfirmation' || key === 'confirmationAudience') {
      return result(draft, true, 'Booking confirmation stays on the Bookings tab.');
    }
    if (EMAIL_ON_MEMBERSHIP[key]) return result(draft, true, 'That notice is edited on the Membership tab.');
    if (!EMAIL_TOGGLES[key]) return result(draft, true, '');
    next[key] = !next[key];
    next.deliveryEnabled = false;
    next.sent = false;
    next.bccAddress = '';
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
    return '<div class="chips school-strip admin-schools" role="group" aria-label="School">' + schools.map(function (school) {
      var on = school.id === id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="admin-school" data-id="' + esc(school.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(school.name) + '</button>';
    }).join('') + '</div>';
  }

  function yn(on, key, locked, scope, words) {
    var label = words === 'onoff' ? (on ? 'ON' : 'OFF') : (on ? 'YES' : 'NO');
    var cls = 'gd-switch' + (on ? ' on' : '') + (locked ? ' is-locked' : '');
    var attrs = ' type="button" class="' + cls + '" data-key="' + esc(key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"';
    if (scope) attrs += ' data-scope="' + esc(scope) + '"';
    if (locked) attrs += ' disabled aria-disabled="true"';
    else attrs += ' data-act="gd-toggle"';
    return '<button' + attrs + '><span class="gd-knob" aria-hidden="true"></span><span class="gd-yn">' + label + '</span></button>';
  }

  function tick(on, key) {
    var cls = 'gd-tick' + (on ? ' on' : '');
    return '<button type="button" class="' + cls + '" data-act="gd-toggle" data-key="' + esc(key) + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + (on ? 'Checked' : 'Unchecked') + '"><span class="gd-box" aria-hidden="true"></span></button>';
  }

  function percent(value) {
    return Number(value).toFixed(2);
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

  function measureField(id, key, value, label, unit, panel, locked) {
    var shown = value == null ? '' : value;
    var dis = locked ? ' disabled aria-disabled="true"' : '';
    return '<div class="gd-measure"><span class="gd-measure-label">' + esc(label) + '</span><span class="gd-fields"><input id="' + id + '" class="gd-num" data-key="' + esc(key) + '" data-panel="' + esc(panel || 'booking') + '" inputmode="decimal" autocomplete="off" aria-label="' + esc(label) + '" value="' + esc(shown) + '"' + dis + '><span class="gd-unit">' + esc(unit) + '</span></span></div>';
  }

  function unitChoice(value, locked) {
    var hours = value === 'days' ? '' : ' selected';
    var days = value === 'days' ? ' selected' : '';
    var dis = locked ? ' disabled aria-disabled="true"' : ' data-act="gd-choice"';
    return '<select class="gd-choice" data-key="cancelNoticeUnit" aria-label="Notice unit"' + dis + '><option value="hours"' + hours + '>Hours</option><option value="days"' + days + '>Days</option></select>';
  }

  function choiceField(value, label) {
    return '<select class="gd-choice" aria-label="' + esc(label) + '" disabled title="This is the Waunakee value. Other choices are not in this preview."><option selected>' + esc(value) + '</option></select>';
  }

  function intro(name, live) {
    if (live) return '<p class="lede">Booking settings for ' + esc(name) + '. Saved values are enforced when a member books or cancels. Nothing is charged.</p>';
    return '<p class="lede">Sample policy for ' + esc(name) + '. Each school starts from its GymDesk values captured Dec 22, 2026. Nothing is saved, sent, or charged.</p>';
  }

  function saveBar(opts) {
    opts = opts || {};
    if (opts.writeEnabled) {
      return '<button type="button" class="big primary gd-save" data-act="gd-save">Save changes</button>' +
        '<p class="meta gd-save-note">Save writes this school\'s settings. Nothing is charged.</p>';
    }
    return '<button type="button" class="big primary gd-save" disabled title="Connect live data to save. Static preview stays read-only.">Save changes</button>' +
      '<p class="meta gd-save-note">Save stays off in the static preview. Connect live data to edit and save.</p>';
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
    var live = opts.writeEnabled === true;
    var locked = !live;
    var noticeUnit = draft.cancelNoticeUnit === 'days' ? 'days' : 'hours';
    var noticeValue = draft.cancelNoticeValue == null ? (noticeUnit === 'days' ? (Number(draft.cancelNoticeHours) || 0) / 24 : draft.cancelNoticeHours) : draft.cancelNoticeValue;
    var notice = measureField('gd-notice', 'cancelNoticeValue', noticeValue, 'Required notice before appointment time', '', 'booking', locked) + unitChoice(noticeUnit, locked);
    var notes = draft.notifications;
    var cancelHelp = 'Members can cancel their own bookings when this is on. This school uses ' + noticeValue + ' ' + noticeUnit + ' of notice. A class template default of ' + draft.classTemplateCancelCutoffMin + ' minutes does not override this notice.';
    var daysField = measureField('gd-days', 'daysInAdvance', draft.daysInAdvance, 'Days in advance', 'Days', 'booking', locked);
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName, live) +
      '<h2>Booking settings</h2><div class="card gd-list">' +
      row('Apply membership access restrictions to bookings', 'A booking follows the same membership access rules as the schedule.', yn(draft.applyMembershipAccess, 'applyMembershipAccess', locked)) +
      row('Require an active membership for roster-only members', 'When on, a member whose access comes only from a directly assigned roster (with no active membership) can no longer self-book.', yn(draft.rosterOnlyNeedsActiveMembership, 'rosterOnlyNeedsActiveMembership', locked)) +
      row('Disable member bookings for overdue payments', 'When on, a past-due balance blocks a member from booking.', yn(draft.disableOverdueBookings, 'disableOverdueBookings', locked)) +
      row('Require card-on-file for member bookings', 'Shown from this school\'s GymDesk setting. Stays off while charges are off, and it is not checked at booking.', yn(!!draft.requireCardOnFile, 'requireCardOnFile', true), { locked: true, badge: 'Billing phase' }) +
      row('Allow members to cancel bookings', cancelHelp, yn(draft.allowMemberCancel, 'allowMemberCancel', locked), { below: notice }) +
      row('Limit future booking period', 'When on, a member cannot book a class more than the days-in-advance value away. The stored days stay even while the limit is off.', yn(draft.limitFutureBooking, 'limitFutureBooking', locked), { below: daysField }) +
      row('Booking cutoff', 'Hours before the session begins. Leave blank for no cutoff. 0 lets a member book up until the start.', '', { below: measureField('gd-cutoff', 'bookingCutoffHours', draft.bookingCutoffHours, 'Booking cutoff in hours', 'Hours', 'booking', locked) }) +
      row('Allow bookings after session start time', draft.allowBookAfterStart ? 'On. A member can still book after the session has started.' : 'Off. A member cannot book once the session has started.', yn(draft.allowBookAfterStart, 'allowBookAfterStart', locked)) +
      row('Charge a late-cancel fee', 'Shown as NO. Staff cancellations are never charged. A fee stays off while charges are off.', yn(false, 'chargeLateCancelFee', true), { locked: true, badge: 'Billing phase' }) +
      row('Refund bookings fees on cancellation', 'Shown as NO. This preview does not refund or charge a booking fee.', yn(false, 'refundFeesOnCancel', true), { locked: true, badge: 'Billing phase' }) +
      row('Members can see who already booked', 'Names on a class list stay inside the member account.', yn(draft.membersSeeWhoBooked, 'membersSeeWhoBooked', locked)) +
      row('Show number of bookings on public schedule sessions', 'This preview does not publish a public schedule.', yn(draft.showBookingCountPublic, 'showBookingCountPublic', locked)) +
      row('Show on instructor\'s dashboard', 'This school shows every booking to the instructor.', choiceField(draft.instructorDashboard, 'Show on instructor dashboard')) +
      row('Automatically check-in bookings when class starts', 'Check-in itself stays off in this preview.', yn(draft.autoCheckInAtStart, 'autoCheckInAtStart', locked)) +
      row('Allow recurring bookings', 'When on, a member can book a repeating class.', yn(draft.allowRecurringBookings, 'allowRecurringBookings', locked)) +
      row('Collect lead details first', 'A new lead is asked for details before the booking is kept.', yn(draft.collectLeadDetailsFirst, 'collectLeadDetailsFirst', locked)) +
      row('Require document signature', 'A missing signature does not block a booking while waivers stay in preview.', yn(draft.requireDocumentSignature, 'requireDocumentSignature', locked)) +
      row('Deduct a session on booking no-show', 'A no-show does not reduce remaining sessions.', yn(draft.deductSessionOnNoShow, 'deductSessionOnNoShow', locked)) +
      row('Change lead status to Booked when they book an appointment', 'The preview does not write a live lead status.', yn(draft.leadStatusBooked, 'leadStatusBooked', locked)) +
      '</div>' +
      '<h2>Booking notifications</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>Email and the staff dashboard only. Delivery stays off, so these switches do not send. Text reminders are not on this page.</p></div></div>' +
      row('Send a booking confirmation Email', 'Nothing is sent from this page.', choiceField(notes.confirmationAudience, 'Booking confirmation audience')) +
      row('Receive copy of cancellation Emails', 'A cancellation copy is not sent.', yn(notes.cancellationCopy, 'cancellationCopy', locked)) +
      row('Send Email reminder 1 day prior', 'Nothing is sent.', yn(notes.reminderDayPrior, 'reminderDayPrior', locked)) +
      row('Send Email reminder hours prior', 'Nothing is sent.', yn(notes.reminderHoursPrior, 'reminderHoursPrior', locked)) +
      row('Send Email to booking no-shows', 'Nothing is sent.', yn(notes.emailNoShows, 'emailNoShows', locked)) +
      row('Consider bookings as no show after', 'This preview does not mark anyone absent.', '', { below: measureField('gd-noshow', 'noShowAfterMinutes', notes.noShowAfterMinutes, 'Minutes after the start', 'Minutes', 'booking', locked) }) +
      row('Release no-show seat to waitlist', 'Uses the no-show delay above when a session has a waitlist.', yn(notes.releaseNoShowToWaitlist, 'releaseNoShowToWaitlist', locked)) +
      row('Charge a no-show fee', 'Shown as NO. A no-show fee stays off while charges are off.', yn(false, 'chargeNoShowFee', true), { locked: true, badge: 'Billing phase' }) +
      row('Stop waitlist promotion after', 'This applies only when the no-show seat release is on.', '', { below: measureField('gd-waitlist', 'stopWaitlistAfterMinutes', notes.stopWaitlistAfterMinutes, 'Minutes into the class', 'Minutes', 'booking', locked) }) +
      row('Send email when recurring bookings fail to create', 'Nothing is sent.', yn(notes.recurringCreateFailedEmail, 'recurringCreateFailedEmail', locked)) +
      row('Who receives booking email notification', 'Nothing is sent from this page.', choiceField(notes.whoReceives, 'Who receives booking email')) +
      row('Dashboard notifications for new bookings', 'The staff desk can show a new booking. Nothing is sent.', yn(notes.dashboardNewBookings, 'dashboardNewBookings', locked)) +
      '</div>' +
      '<p class="gd-later">Booking widget and custom booking forms are not in this phase. Members book classes from the member portal.</p>' +
      saveBar(opts);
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
      row('Absence dashboard notification', 'Waunakee shows a notice after 2 weeks without a check-in. The Attendance tab is where tracking is turned on. This preview does not record a check-in.', choiceField(notices.absenceDashboard, 'Absence dashboard notification')) +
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

  function openPanel(panelName, id, body) {
    return '<section class="admin-section gd-settings" data-panel="' + esc(panelName) + '" data-school="' + esc(id) + '">' + body + '</section>';
  }

  function lockedNumber(fieldId, value, label, unit) {
    return '<div class="gd-measure"><span class="gd-measure-label">' + esc(label) + '</span><span class="gd-fields"><input id="' + fieldId + '" class="gd-num" disabled aria-disabled="true" inputmode="decimal" aria-label="' + esc(label) + '" value="' + esc(value) + '"><span class="gd-unit">' + esc(unit) + '</span></span></div>';
  }

  function attendanceHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(attendanceSettings(id), opts.draft);
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Attendance tracking</h2><div class="card gd-list">' +
      row('Enable Attendance Tracking', 'On matches Waunakee. This preview does not record a check-in.', yn(draft.enableTracking, 'enableTracking', false)) +
      row('Show recent check-ins', 'On matches Waunakee.', yn(draft.showRecentCheckins, 'showRecentCheckins', false)) +
      row('Allow check-in with name search', 'On matches Waunakee.', yn(draft.nameSearch, 'nameSearch', false)) +
      row('Allow members to check-out for exact visit duration tracking', 'Off matches Waunakee.', yn(draft.checkoutDuration, 'checkoutDuration', false)) +
      row('Allow to log-out from front-desk mode', 'Off matches Waunakee.', yn(draft.logoutFrontDesk, 'logoutFrontDesk', false)) +
      row('Allow managers to add unscheduled sessions', 'On matches Waunakee. This preview does not add a session.', yn(draft.managersUnscheduled, 'managersUnscheduled', false)) +
      row('Allow members to edit their check-in code', 'On matches Waunakee.', yn(draft.membersEditCode, 'membersEditCode', false, '', 'onoff')) +
      row('Check-in Code Digit Count', 'Waunakee uses 4 digits.', '', { below: measureField('gd-code-digits', 'codeDigits', draft.codeDigits, 'Digits', 'Digits', 'attendance') }) +
      row('Check-in notification sound', 'Off matches Waunakee.', yn(draft.checkinSound, 'checkinSound', false, '', 'onoff')) +
      row('Enable attendance tracking with no schedule/classes', 'Off matches Waunakee.', yn(draft.trackingWithoutSchedule, 'trackingWithoutSchedule', false, '', 'onoff')) +
      row('Show promotion progress on the check-in screen', 'Off matches Waunakee.', yn(draft.promotionOnCheckin, 'promotionOnCheckin', false)) +
      '</div>' +
      '<h2>Check-in control</h2><div class="card gd-list">' +
      row('Require Active Membership', 'On matches Waunakee.', yn(draft.requireActiveMembership, 'requireActiveMembership', false)) +
      row('Require an active membership for roster-only members', 'When on, a member whose access comes only from a directly assigned roster (with no active membership) can no longer check in.', yn(draft.rosterOnlyNeedsMembership, 'rosterOnlyNeedsMembership', false)) +
      row('Allow members to check-in through online account', 'Off matches Waunakee.', yn(draft.onlineCheckin, 'onlineCheckin', false)) +
      row('Require Card-on-file', 'Shown as NO. Stays off while charges are off.', yn(false, 'requireCardOnFile', true), { locked: true, badge: 'Billing phase' }) +
      row('Require Document Signature', 'Off matches Waunakee. A missing signature does not block check-in in this preview.', yn(draft.requireDocumentSignature, 'requireDocumentSignature', false)) +
      row('Disable check-in for overdue payments', 'Waunakee leaves this at No.', choiceField(draft.disableOverdue, 'Disable check-in for overdue payments')) +
      row('Require booking for bookable sessions', 'Off matches Waunakee.', yn(draft.requireBooking, 'requireBooking', false)) +
      row('Members can check-in at other account gyms', 'Off matches Waunakee.', yn(draft.otherGyms, 'otherGyms', false)) +
      row('Receive Email notifications for failed check-ins', 'On matches Waunakee. Nothing is sent.', yn(draft.failedCheckinEmail, 'failedCheckinEmail', false)) +
      row('Show leads in check-in name search', 'On matches Waunakee.', yn(draft.showLeadsInSearch, 'showLeadsInSearch', false)) +
      row('Allow frozen members to check-in', 'Off matches Waunakee.', yn(draft.frozenCheckin, 'frozenCheckin', false)) +
      row('Members can only check-in before session starts', 'Off matches Waunakee.', yn(draft.onlyBeforeStart, 'onlyBeforeStart', false)) +
      row('First membership payment required to check-in', 'Off matches Waunakee. This preview does not take a payment.', yn(draft.firstPaymentRequired, 'firstPaymentRequired', false)) +
      row('Members can check-in to multiple sessions at once', 'On matches Waunakee.', yn(draft.multipleSessions, 'multipleSessions', false)) +
      row('Automatically check-in to first available session', 'Off matches Waunakee.', yn(draft.autoFirstSession, 'autoFirstSession', false)) +
      row('Time to check-in before class', 'Waunakee leaves this Unlimited.', choiceField(draft.checkinWindow, 'Time to check-in before class')) +
      row('Allow check-in after class has started', 'Waunakee leaves this at Always.', choiceField(draft.checkinAfterStart, 'Allow check-in after class has started')) +
      row('Allow unconfirmed website sign-ups to check-in', 'Off matches Waunakee.', yn(draft.unconfirmedSignups, 'unconfirmedSignups', false)) +
      '</div>' +
      '<h2>Check-in waiver</h2><div class="card gd-list">' +
      row('Show check-in waiver', 'Off matches Waunakee.', yn(draft.showWaiver, 'showWaiver', false)) +
      '</div>' +
      '<h2>Membership cards</h2><div class="card gd-list">' +
      row('Check-in Method', 'Waunakee prints a barcode. Choose which type of code to use on the card.', choiceField(draft.checkinMethod, 'Check-in method')) +
      row('Show current membership on card', 'Off matches Waunakee.', yn(draft.showMembershipOnCard, 'showMembershipOnCard', false)) +
      '</div>' +
      '<p class="gd-later">No extra fields are printed on the card. Importing attendance is not in this preview.</p>' +
      saveBar();
    return openPanel('attendance', id, body);
  }

  function billingHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(billingSettings(id), opts.draft);
    var phase = { locked: true, badge: 'Billing phase' };
    var retries = (draft.retrySchedule || []).map(function (item) {
      var unit = item.afterDays === 1 ? 'day' : 'days';
      return '<li><span class="gd-reason">' + esc(item.type) + '</span><span>after ' + esc(item.afterDays) + ' ' + unit + '</span></li>';
    }).join('');
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<p class="gd-later">Billing phase. Every control on this tab is visible and stays off. Nothing is charged, retried, or sent.</p>' +
      '<h2>Billing settings</h2><div class="card gd-list">' +
      row('Retry failed payments', 'Shown as YES. Retry failed payments after several days. This preview does not retry a payment.', yn(true, 'retryFailedPayments', true), phase) +
      row('Retry schedule', 'Auto payments after 1 day, after 4 days, and after 7 days.', '', { locked: true, badge: 'Billing phase', below: '<ol class="gd-sources">' + retries + '</ol>' }) +
      row('Late fee grace period', 'Shown as 5 days. A late fee stays off while charges are off.', '', Object.assign({ below: lockedNumber('gd-grace', draft.lateFeeGraceDays, 'Days', 'Days') }, phase)) +
      row('Show Invoice number', 'Shown as NO.', yn(false, 'showInvoiceNumber', true), phase) +
      row('Processing fees', 'Card 2.90%. Bank debit 0.80%. Add an additional fee for a card or a bank debit. Fees stay off while charges are off.', '', Object.assign({ below: lockedNumber('gd-card-fee', percent(draft.cardFeePercent), 'Payment card fee', '%') + lockedNumber('gd-bank-fee', percent(draft.bankDebitFeePercent), 'Bank debit fee', '%') }, phase)) +
      '</div>' +
      '<p class="meta">GymDesk retries auto payments after 1, 4, and 7 days. The CRM retry schedule is day 0, +3, +7, and +14. This page does not change billing.</p>' +
      '<h2>Payment notifications</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>Email only. Delivery stays off, so these switches do not send.</p></div></div>' +
      row('Send Email invoices by default', 'Shown as NO. Nothing is sent.', yn(false, 'emailInvoicesByDefault', true), phase) +
      row('Receipt Emails', 'Shown as YES. Nothing is sent.', yn(true, 'receiptEmails', true), phase) +
      row('Failed/overdue payments Emails', 'Shown as YES. Nothing is sent.', yn(true, 'failedOverdueEmails', true), phase) +
      row('Send Scheduled Payment Reminders', 'Shown as NO. Nothing is sent.', yn(false, 'scheduledPaymentReminders', true), phase) +
      '</div>' +
      '<h2>Payment schedule</h2><div class="card gd-list">' +
      row('Autopay', 'Waunakee runs autopay at 6:00am. This preview does not run it.', choiceField(draft.autopayTime, 'Autopay time'), phase) +
      row('Manual and Invoice Payments', 'Waunakee runs these at 6:00am. This preview does not run them.', choiceField(draft.manualInvoiceTime, 'Manual and invoice payment time'), phase) +
      row('Automatically mark manual payments as paid on the due date', 'Shown as NO.', yn(false, 'markManualPaidOnDue', true), phase) +
      row('Set a default Payment Day', 'Shown as NO. Set a default payment day for recurring payments. The initial payment would be prorated to that day. This preview does not set one.', yn(false, 'defaultPaymentDay', true), phase) +
      row('Apply discounts to prorated payments', 'Shown as YES. Discounts stay off while charges are off.', yn(true, 'discountsOnProrated', true), phase) +
      row('Receive a daily payment report via Email', 'Shown as YES. Nothing is sent.', yn(true, 'dailyPaymentReport', true), phase) +
      '</div>' +
      '<p class="gd-later">Retail sales are taxable. Martial-arts tuition is not. This preview does not put one tax rate on every product sale.</p>' +
      saveBar();
    return openPanel('billing', id, body);
  }

  function leadsHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(leadSettings(id), opts.draft);
    var sources = (draft.sources || []).map(function (item) { return '<li>' + esc(item.label) + '</li>'; }).join('');
    var statuses = (draft.statuses || []).map(function (label) { return '<li>' + esc(label) + '</li>'; }).join('');
    var field = draft.customField || {};
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Acquisition sources</h2><div class="card gd-reasons-card"><ol class="gd-sources">' + sources + '</ol><p class="meta">Reorder and edit stay off while writes are off. The list matches GymDesk on Dec 4, 2026.</p></div>' +
      '<div class="card gd-list">' +
      row('Require a source on leads', 'Staff must select a source when they create or edit a lead. Off matches Waunakee.', yn(draft.requireSource, 'requireSource', false, '', 'onoff')) +
      '</div>' +
      '<h2>Lead statuses</h2><div class="card gd-reasons-card"><ol class="gd-sources">' + statuses + '</ol><p class="meta">Customize the status a lead can have. Reorder and edit stay off while writes are off.</p></div>' +
      '<h2>Custom lead field</h2><div class="card gd-list">' +
      row('Which program would you like to learn more about?', 'Capture additional information on the lead profile. Field type is Dropdown. Use for Leads. The five option labels were not on the Dec 4 capture, so this preview does not list them.', choiceField(field.fieldType || 'Dropdown', 'Custom lead field type'), { below: '<p class="meta">5 options · Use for Leads</p>' }) +
      '</div>' +
      '<p class="gd-later">The CRM uses its own referral reward. A GymDesk reward amount is not shown here.</p>' +
      saveBar();
    return openPanel('leads', id, body);
  }

  function absenceHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var membership = useDraft(membershipSettings(id), opts.draft);
    var notices = membership.notices || {};
    var docs = membership.documents || {};
    var ynText = function (on) { return on ? 'YES' : 'NO'; };
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(membership.schoolName) +
      '<h2>Absence alert</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><h3>Absence dashboard notification</h3><p>' + esc(notices.absenceDashboard || '2 Weeks absence') + '. Show a notification when a member has not checked in for that long. This row lives on the Membership tab, under Member notifications. It is not a second control here.</p></div>' +
      '<button type="button" class="textbtn" data-act="admin-tab" data-tab="membership">Open Membership</button></div></div>' +
      '<h2>Documents</h2><div class="card gd-list"><div class="gd-row is-plain"><div class="gd-copy"><h3>Signature rules</h3><p>These rows already live on the Membership tab: Require Guardian Signature for minors (' + ynText(docs.guardianForMinors) + '), Minor age ' + esc(docs.minorAge) + ', Require both minor and guardian signatures (' + ynText(docs.bothSignatures) + '), and Email membership contracts for signature (' + ynText(docs.emailContracts) + ', not sent).</p></div></div></div>' +
      saveBar();
    return openPanel('absence', id, body);
  }

  function shopHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(shopSettings(id), opts.draft);
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Inventory</h2><div class="card gd-list">' +
      row('Receive Email notifications when inventory falls below a certain amount', 'On matches Waunakee. Nothing is sent.', yn(draft.lowInventoryEmail, 'lowInventoryEmail', false, '', 'onoff'), { below: measureField('gd-low-stock', 'lowInventoryThreshold', draft.lowInventoryThreshold, 'Low inventory threshold', 'Items', 'shop') }) +
      '</div>' +
      '<h2>Point of sale</h2><div class="card gd-list">' +
      row('Show product images', 'On matches Waunakee.', yn(draft.showProductImages, 'showProductImages', false)) +
      row('Open cart popup when adding products to sale', 'On matches Waunakee.', yn(draft.openCartPopup, 'openCartPopup', false)) +
      '</div>' +
      '<h2>Online shop</h2><div class="card gd-list">' +
      row('Online Shop Active', 'On matches Waunakee. This preview does not open a live shop.', yn(draft.onlineShopActive, 'onlineShopActive', false)) +
      row('In-person pickup', 'Checked matches Waunakee.', tick(draft.pickup, 'pickup')) +
      row('Shipping', 'Unchecked matches Waunakee.', tick(draft.shipping, 'shipping')) +
      row('Accept international orders', 'Off matches Waunakee.', yn(draft.internationalOrders, 'internationalOrders', false, '', 'onoff')) +
      row('Receive an Email notification when a sale is completed through the online shop', 'On matches Waunakee. Nothing is sent.', yn(draft.saleEmail, 'saleEmail', false, '', 'onoff')) +
      '</div>' +
      saveBar();
    return openPanel('shop', id, body);
  }

  function mailTitle(draft) {
    if (draft.locationId === 'goninjaW' || draft.locationId === 'goninjaV') return draft.schoolName;
    return 'LVLUP Martial Arts - ' + draft.schoolName;
  }

  function emailHtml(opts) {
    opts = opts || {};
    var id = known(opts.locationId) ? opts.locationId : 'waunakee';
    var draft = useDraft(emailSettings(id), opts.draft);
    var notices = opts.notices || draft;
    var onMembership = { locked: true, badge: 'On Membership' };
    var design = draft.design || {};
    var mark = (draft.locationId === 'goninjaW' || draft.locationId === 'goninjaV') ? 'GO NINJA' : 'LVLUP';
    var preview = '<div class="gd-mail"><div class="gd-mail-head"><strong>' + mark + '</strong><span>' + esc(mailTitle(draft)) + '</span></div><div class="gd-mail-body"><p>Email content would be here</p><span class="gd-mail-btn">Example button</span></div></div>';
    var body = (opts.omitChips ? '' : chips(schoolsOf(opts), id)) + intro(draft.schoolName) +
      '<h2>Email sending</h2><div class="card gd-list">' +
      '<div class="gd-row is-plain"><div class="gd-copy"><p>The global switch is shown here. Delivery stays off, so nothing is sent.</p></div></div>' +
      row('Email Sending Active', 'On matches Waunakee. Enable or disable email sending globally. This preview still does not send.', yn(draft.sendingActive, 'sendingActive', false)) +
      row('Direct replies to member / lead profile', 'On matches Waunakee.', yn(draft.directReplies, 'directReplies', false)) +
      row('Track Email Opens', 'Off matches Waunakee. Opens would be tracked with an image at the bottom of the email. Many providers hide images, so that count is incomplete. This preview does not add a tracking image.', yn(draft.trackOpens, 'trackOpens', false)) +
      '</div>' +
      '<h2>Bcc all outgoing emails</h2><div class="card gd-list">' +
      row('BCC address', 'Empty matches Waunakee. Set the address you want to receive a copy to. This preview does not store one.', '', { below: '<input class="gd-bcc" disabled aria-disabled="true" aria-label="BCC address" value="" placeholder="None">' }) +
      row('Receive a copy of emails sent via automations', 'Off matches Waunakee. Nothing is sent.', yn(draft.automationCopies, 'automationCopies', false)) +
      '</div>' +
      '<h2>Notification timing</h2><div class="card gd-list">' +
      row('Member notification timing', 'Waunakee sends member notices at 9:00am. Nothing is sent.', choiceField(draft.memberNotificationTime, 'Member notification timing')) +
      row('Booking notification timing', 'Waunakee sends booking notices at 8:00am. Nothing is sent.', choiceField(draft.bookingNotificationTime, 'Booking notification timing')) +
      row('Billing notification timing', 'Waunakee sends billing notices at 8:00am. Nothing is sent.', choiceField(draft.billingNotificationTime, 'Billing notification timing')) +
      '</div>' +
      '<h2>Email notifications</h2><div class="card gd-list">' +
      row('Send Welcome Email to new signups', 'YES matches Waunakee. Edited on the Membership tab. Nothing is sent.', yn(!!notices.welcomeEmail, 'welcomeEmail', true), onMembership) +
      row('Send Happy Birthday Notices', 'YES matches Waunakee. Recipients are Active members. Edited on the Membership tab. Nothing is sent.', yn(!!notices.birthdayNotices, 'birthdayNotices', true), Object.assign({ below: '<div class="gd-measure"><span class="gd-measure-label">Send happy birthday to</span>' + choiceField(notices.birthdayAudience || 'Active members', 'Birthday notice audience') + '</div>' }, onMembership)) +
      row('Membership expiration reminder - 1 week prior', 'YES matches Waunakee. Edited on the Membership tab. Nothing is sent.', yn(!!notices.expiryWeekPrior, 'expiryWeekPrior', true), onMembership) +
      row('Membership expiration notification', 'YES matches Waunakee. Edited on the Membership tab. Nothing is sent.', yn(!!notices.expirationNotification, 'expirationNotification', true), onMembership) +
      '</div>' +
      '<p class="gd-later">Booking confirmation stays on the Bookings tab, set to To members only. This page does not add a second switch.</p>' +
      '<h2>Email design</h2><div class="card gd-list">' +
      row('Email Header', 'Waunakee uses a dark header.', choiceField(design.header, 'Email header')) +
      row('Gym name and logo', 'Waunakee shows both.', choiceField(design.nameAndLogo, 'Gym name and logo')) +
      row('Text alignment', 'Waunakee centers the email.', choiceField(design.alignment, 'Text alignment'), { below: preview }) +
      '</div>' +
      saveBar();
    return openPanel('email', id, body);
  }

  var api = {
    LOCATIONS: LOCATIONS,
    bookingSettings: bookingSettings,
    membershipSettings: membershipSettings,
    attendanceSettings: attendanceSettings,
    billingSettings: billingSettings,
    leadSettings: leadSettings,
    shopSettings: shopSettings,
    emailSettings: emailSettings,
    canonical: canonical,
    applyBooking: applyBooking,
    applyMembership: applyMembership,
    applyAttendance: applyAttendance,
    applyBilling: applyBilling,
    applyLeads: applyLeads,
    applyShop: applyShop,
    applyEmail: applyEmail,
    schoolChipsHtml: schoolChipsHtml,
    bookingsHtml: bookingsHtml,
    membershipHtml: membershipHtml,
    attendanceHtml: attendanceHtml,
    billingHtml: billingHtml,
    leadsHtml: leadsHtml,
    absenceHtml: absenceHtml,
    shopHtml: shopHtml,
    emailHtml: emailHtml,
  };
  root.CrmGymdeskSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
