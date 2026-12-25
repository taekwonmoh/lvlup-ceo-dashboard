/* Settings on the live CRM. Every box here is saved by the server and obeyed by it.
 * Nothing is filled in with samples: a page that cannot load says so, and a value
 * counts as saved only after the server answers with it. */
(function (root) {
  var MENU = [
    ['info', 'School info'], ['booking', 'Class booking'], ['payments', 'Payments'], ['memberships', 'Memberships'],
    ['checkin', 'Check-in'], ['messages', 'Messages'], ['waivers', 'Waivers'], ['shop', 'Pro shop'], ['import', 'Import'],
    ['staff', 'Staff access'], ['connections', 'Connections'], ['history', 'History'],
  ];

  /* kind: switch, whole, decimal (scale), span (minutes), text, limit (whole or no limit) */
  var FIELDS = {
    info: [
      { key: 'name', label: 'School name', kind: 'text', help: 'Used where an automation says the school’s name. Receipts and the website keep their own.' },
    ],
    booking: [
      { head: 'When families can book' },
      { key: 'limitFutureBooking', label: 'Limit how far ahead families can book', kind: 'switch' },
      { key: 'daysInAdvance', label: 'Days ahead', kind: 'whole', when: 'limitFutureBooking' },
      { key: 'bookingCutoffMinutes', label: 'Booking closes this long before class', kind: 'span', help: '0 keeps booking open until class starts.' },
      { key: 'allowBookAfterStart', label: 'Families can book after class starts', kind: 'switch' },
      { head: 'Canceling' },
      { key: 'allowMemberCancel', label: 'Families can cancel their own booking', kind: 'switch', help: 'When off, they have to ask the school.' },
      { key: 'cancelNoticeMinutes', label: 'Notice needed to cancel', kind: 'span', when: 'allowMemberCancel', help: 'A class with its own cancel time keeps it.' },
      { head: 'Who can book' },
      { key: 'requireCardOnFile', label: 'A saved card or bank account is needed to book', kind: 'switch', help: 'Starts to apply when the CRM bills tuition at this school. Until then nobody needs one.' },
      { key: 'blockWhenOverdue', label: 'Stop bookings when a payment is overdue', kind: 'switch', help: 'Staff can still book them with a reason.' },
      { head: 'Privacy' },
      { key: 'familiesSeeWhoBooked', label: 'Families can see who else is booked', kind: 'switch', help: 'For classes and events. When off, they see their own family and how many spots are left.' },
    ],
    payments: [
      { head: 'Sales tax' },
      { key: 'shopTaxMilli', label: 'Sales tax on shop sales', kind: 'decimal', scale: 1000, unit: '%', help: 'Added to taxable items at the register. Tuition is not taxed.' },
      { head: 'Card and bank fees on tuition' },
      { key: 'passFee', label: 'Families pay the fee', kind: 'switch', help: 'Added to tuition. Shop sales never carry this fee.' },
      { key: 'cardBps', label: 'Card fee', kind: 'decimal', scale: 100, unit: '%', when: 'passFee' },
      { key: 'cardFixedCents', label: 'Plus, each card payment', kind: 'decimal', scale: 100, unit: '$', when: 'passFee', help: 'The card fee always stops at 3% of the payment.' },
      { key: 'bankBps', label: 'Bank fee', kind: 'decimal', scale: 100, unit: '%', when: 'passFee' },
      { key: 'bankFixedCents', label: 'Plus, each bank payment', kind: 'decimal', scale: 100, unit: '$', when: 'passFee' },
      { example: true },
      { head: 'Receipts' },
      { key: 'receipts', label: 'Email a receipt after each payment and refund', kind: 'switch' },
    ],
    memberships: [
      { key: 'cancelNoticeDays', label: 'Days of notice to cancel a membership', kind: 'whole', help: 'Counted from the written request. Cancellations already set keep their date. Requests still waiting use the new number.' },
      { key: 'holdMaxDays', label: 'Longest hold, in days', kind: 'limit', help: 'Leave blank for no limit. Holds already set stay.' },
      { key: 'holdsPerYear', label: 'Holds allowed in 12 months', kind: 'limit', help: 'Leave blank for no limit.' },
      { head: 'Holds families place online' },
      { key: 'familyHolds', label: 'Families can place their own hold', kind: 'switch', help: 'A parent, or an adult member, does it on the members site without waiting for staff. You see each one on the profile and in Pipeline, On Hold. While GymDesk still collects tuition, freeze the student there too.' },
      { key: 'familyHoldMinMonths', label: 'Shortest hold, in months', kind: 'whole', when: 'familyHolds' },
      { key: 'familyHoldMaxDays', label: 'Longest hold for families, in days', kind: 'whole', when: 'familyHolds', help: 'One testing cycle is 70 days, which is 10 weeks.' },
      { key: 'familyHoldNoticeDays', label: 'Days ahead a family has to ask', kind: 'whole', when: 'familyHolds' },
      { key: 'familyHoldsPerYear', label: 'Holds for each student in a calendar year', kind: 'whole', when: 'familyHolds', help: 'Holds staff place count too.' },
      { key: 'familyEmail', label: 'Email address families write to', kind: 'text', blank: true, help: 'Shown to families who want to cancel or change a hold. Cancelling is by email only.' },
    ],
    checkin: [
      { key: 'minutesBefore', label: 'Check-in opens this many minutes before class', kind: 'whole' },
      { key: 'minutesAfter', label: 'Check-in closes this many minutes after class starts', kind: 'whole' },
      { key: 'distanceM', label: 'How close a phone must be to check in, in meters', kind: 'whole', needs: 'distanceWorks' },
    ],
    messages: [
      { key: 'reviewLink', label: 'Google review link', kind: 'text', blank: true, help: 'Used when a review request goes out. Leave blank to have none.' },
    ],
  };
  var PLAN_FIELDS = [
    { key: 'name', label: 'Name', kind: 'text' },
    { key: 'priceCents', label: 'Price', kind: 'decimal', scale: 100, unit: '$' },
    { key: 'active', label: 'For sale to new members', kind: 'switch' },
    { key: 'publicSale', label: 'Show on the website join page', kind: 'switch' },
  ];
  var PROGRAMS = [['taekwondo', 'Taekwondo'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['leadership', 'ADP'], ['goninja', 'Go Ninja']];
  var INTERVALS = { monthly: 'a month', every_4_weeks: 'every 4 weeks', weekly: 'a week', every_2_weeks: 'every 2 weeks', every_6_months: 'every 6 months', yearly: 'a year', prepaid_term: 'prepaid' };
  var SPANS = [['1', 'minutes'], ['60', 'hours'], ['1440', 'days']];

  function state(ui) {
    if (!ui.settingsDesk) ui.settingsDesk = { page: 'info', schools: {}, staff: null, busy: false, plan: null, login: null };
    return ui.settingsDesk;
  }

  function schoolState(ctx) {
    var st = state(ctx.ui);
    var id = ctx.scope;
    if (!id || id === 'all') return null;
    if (!st.schools[id]) st.schools[id] = { id: id, status: '', error: '', body: null, drafts: {}, problems: {}, history: null };
    return st.schools[id];
  }

  function problem(res, fallback) {
    if (res.offline) return 'The CRM did not answer. ' + fallback;
    return (res.body && res.body.error && res.body.error.message) || fallback;
  }

  /* ---- loading. Each request is asked once; an error waits for Try again. ---- */

  function load(ctx, sc) {
    sc.status = 'loading';
    var asked = sc.asked = (sc.asked || 0) + 1;
    return ctx.api('/v1/settings/' + sc.id).then(function (res) {
      if (sc.asked !== asked) return;
      if (res.ok && res.body && res.body.sections) { sc.body = res.body; sc.status = 'ready'; sc.error = ''; }
      else { sc.status = 'error'; sc.error = problem(res, 'Settings could not be loaded.'); }
      redraw(ctx);
    });
  }

  function loadHistory(ctx, sc) {
    sc.history = { status: 'loading', rows: [] };
    ctx.api('/v1/settings/' + sc.id + '/history').then(function (res) {
      sc.history = res.ok && res.body && res.body.history
        ? { status: 'ready', rows: res.body.history }
        : { status: 'error', error: problem(res, 'The history could not be loaded.'), rows: [] };
      redraw(ctx);
    });
  }

  function loadStaff(ctx) {
    var st = state(ctx.ui);
    st.staff = { status: 'loading' };
    ctx.api('/v1/admin/staff').then(function (res) {
      st.staff = res.ok && res.body && res.body.staff
        ? { status: 'ready', body: res.body }
        : { status: 'error', error: problem(res, 'The staff list could not be loaded.') };
      redraw(ctx);
    });
  }

  function redraw(ctx) {
    if (ctx.ui.tab !== 'people' || ctx.ui.peopleView !== 'settings') return;
    var doc = root.document;
    var focused = doc.activeElement && doc.activeElement.id;
    ctx.ui.holdScroll = true;
    ctx.render();
    var again = focused && String(focused).indexOf('set-') === 0 ? doc.getElementById(focused) : null;
    if (again) again.focus();
  }

  /* ---- values ---- */

  function trimmed(number) { return String(Number(number.toFixed(3))); }

  function shown(field, value) {
    if (field.kind === 'decimal') return field.unit === '$' ? (value / field.scale).toFixed(2) : trimmed(value / field.scale);
    if (field.kind === 'span') {
      var unit = value && value % 1440 === 0 ? 1440 : (value && value % 60 === 0 ? 60 : 1);
      return { n: String(value / unit), unit: String(unit) };
    }
    if (field.kind === 'switch') return value === true;
    return value == null ? '' : String(value);
  }

  /** What the server should get, or { error }. */
  function parsed(field, raw) {
    if (field.kind === 'switch') return { value: raw === true };
    if (field.kind === 'text') {
      var text = String(raw).trim();
      if (!text && !field.blank) return { error: field.label + ' cannot be blank.' };
      return { value: text || null };
    }
    var typed = String(field.kind === 'span' ? raw.n : raw).trim();
    if (field.kind === 'limit' && !typed) return { value: null };
    if (field.kind === 'decimal') {
      var scaled = Number(typed) * field.scale;
      if (!/^\d+(\.\d+)?$|^\.\d+$/.test(typed) || Math.abs(scaled - Math.round(scaled)) > 1e-6) return { error: field.label + ' is not a number the CRM can use.' };
      return { value: Math.round(scaled) };
    }
    if (!/^\d+$/.test(typed)) return { error: field.label + ' must be a whole number.' };
    return { value: Number(typed) * (field.kind === 'span' ? Number(raw.unit) : 1) };
  }

  /** The changed keys, ready to send. A half-typed box is an error, never a guess. */
  function changesOf(fields, values, draft) {
    var changes = {};
    var error = '';
    fields.forEach(function (field) {
      if (!field.key || !(field.key in draft)) return;
      var out = parsed(field, draft[field.key]);
      if (out.error) error = error || out.error;
      else if (out.value !== (values[field.key] == null ? null : values[field.key])) changes[field.key] = out.value;
    });
    return { changes: changes, error: error, any: !!error || Object.keys(changes).length > 0 };
  }

  function current(field, values, draft) { return field.key in draft ? draft[field.key] : shown(field, values[field.key]); }

  /* ---- drawing ---- */

  function fieldHtml(ctx, field, values, draft, opts) {
    var esc = ctx.esc;
    if (field.head) return '<h3>' + esc(field.head) + '</h3>';
    if (field.when && current({ key: field.when, kind: 'switch' }, values, draft) !== true) return '';
    var id = 'set-' + opts.form + '-' + field.key;
    var value = current(field, values, draft);
    var off = opts.locked && opts.locked.indexOf(field.key) >= 0 ? ' disabled' : '';
    var data = ' data-act="set-field" data-form="' + opts.form + '" data-key="' + field.key + '"' + off;
    var help = (field.help ? '<span class="set-help">' + esc(field.help) + '</span>' : '') +
      (opts.notes && opts.notes[field.key] ? '<span class="set-note">' + esc(opts.notes[field.key]) + '</span>' : '');
    if (field.kind === 'switch') {
      return '<label class="set-switch" for="' + id + '"><span>' + esc(field.label) + help + '</span>' +
        '<input type="checkbox" role="switch" id="' + id + '"' + (value ? ' checked' : '') + data + '></label>';
    }
    var box;
    if (field.kind === 'span') {
      box = '<span class="set-pair"><input id="' + id + '" inputmode="numeric" value="' + esc(value.n) + '"' + data + ' data-part="n">' +
        '<select aria-label="Minutes, hours, or days"' + data + ' data-part="unit">' + SPANS.map(function (row) {
          return '<option value="' + row[0] + '"' + (row[0] === value.unit ? ' selected' : '') + '>' + row[1] + '</option>';
        }).join('') + '</select></span>';
    } else {
      var narrow = field.kind !== 'text';
      box = '<span class="set-box' + (narrow ? ' narrow' : '') + '">' + (field.unit === '$' ? '<i>$</i>' : '') +
        '<input id="' + id + '"' + (narrow ? ' inputmode="' + (field.kind === 'decimal' ? 'decimal' : 'numeric') + '"' : '') +
        (field.kind === 'limit' ? ' placeholder="No limit"' : '') + ' value="' + esc(value) + '"' + data + '>' + (field.unit === '%' ? '<i>%</i>' : '') + '</span>';
    }
    return '<div class="set-row"><label for="' + id + '">' + esc(field.label) + help + '</label>' + box + '</div>';
  }

  function errorCard(ctx, text, act) {
    return '<div class="card"><p>' + ctx.esc(text) + '</p><button type="button" class="big" data-act="' + act + '">Try again</button></div>';
  }

  function money(cents) { return '$' + (cents / 100).toFixed(2); }

  function feeLine(label, cents) { return label + ': ' + money(10000) + ' + ' + money(cents) + ' = ' + money(10000 + cents); }

  /** The same sum the server charges, on the numbers in the boxes now. */
  function exampleHtml(values, draft) {
    var now = {};
    FIELDS.payments.forEach(function (field) {
      if (!field.key) return;
      var out = field.key in draft ? parsed(field, draft[field.key]) : { value: values[field.key] };
      now[field.key] = out.error ? null : out.value;
    });
    if (now.passFee !== true) return 'On $100.00 of tuition the family pays $100.00 by card or bank.';
    var fee = function (bps, cents) { return bps == null || cents == null ? null : Math.round(10000 * bps / 10000) + cents; };
    var card = fee(now.cardBps, now.cardFixedCents);
    if (card > 300) card = 300; // 3% of the $100 example
    var bank = fee(now.bankBps, now.bankFixedCents);
    if (card == null || bank == null) return 'Finish the numbers to see an example.';
    return 'On $100.00 of tuition the family pays<br>' + feeLine('Card', card) + '<br>' + feeLine('Bank', bank);
  }

  /** Where the old settings page said something the CRM was not doing. */
  function notesFor(section) {
    var out = {};
    (section.notes || []).forEach(function (note) {
      var field = FIELDS.booking.filter(function (row) { return row.key === note.key; })[0];
      if (!field) return;
      out[note.key] = 'GymDesk had this ' + (field.kind === 'switch' ? '' : 'at ') + historyValue(field, note.old) + '. The CRM does what is shown here until you save.';
    });
    if (section.values && 'familyEmail' in section.values && !section.values.familyEmail) {
      out.familyEmail = section.familyEmailNow ? 'Blank, so families see ' + section.familyEmailNow + '.' : 'Not filled in, so families are told to ask the front desk for it.';
    }
    return out;
  }

  function saveBar(form, dirty, busy, text) {
    return '<p class="set-problem" id="set-problem" role="alert">' + (text || '') + '</p>' +
      '<div class="set-bar"><button type="button" class="big" data-act="set-undo" data-form="' + form + '"' + (dirty && !busy ? '' : ' disabled') + '>Undo changes</button>' +
      '<button type="button" class="big primary" data-act="set-save" data-form="' + form + '"' + (dirty && !busy ? '' : ' disabled') + '>' + (busy ? 'Saving…' : 'Save') + '</button></div>';
  }

  function sectionHtml(ctx, sc, page) {
    var section = sc.body.sections[page];
    if (!section) return '<div class="card"><p>Payment settings are not on your login. Ask an owner.</p></div>';
    var draft = sc.drafts[page] || {};
    var status = sc.body.status;
    var intro = '';
    var after = '';
    if (page === 'booking') {
      after = '<p class="set-help">Class size and waitlist are set on each class. <a href="#schedule">Open the schedule</a></p>';
    } else if (page === 'payments') {
      intro = paymentStatus(status);
      if (section.ownerOnly.length) intro += '<p class="set-help">Only an owner can change sales tax and fees.</p>';
      if (!status.receiptsSending) after = '<p class="set-help">Receipts are not being sent from the CRM yet, whatever this is set to.</p>';
    } else if (page === 'checkin' && !section.distanceWorks) {
      after = '<p class="set-help">Phone check-in by distance is not set up at this school. Kiosk and staff check-in work as usual.</p>';
    } else if (page === 'messages') {
      after = '<h3>Who messages come from</h3><dl class="set-facts"><dt>Email</dt><dd>' + ctx.esc(section.emailFrom || 'Not set') + '</dd><dt>Replies go to</dt><dd>' + ctx.esc(section.replyTo || 'Not set') + '</dd><dt>Texts</dt><dd>' +
        (connected(status, 'text') ? 'Your school’s text number' : 'Not connected') + '</dd></dl>' +
        '<p class="set-help">These come from the email and text accounts and are not edited here. <a href="#messages-system">See the automatic emails</a></p>';
    }
    var opts = { form: page, locked: section.ownerOnly, notes: notesFor(section) };
    var rows = FIELDS[page].map(function (field) {
      if (field.example) return '<p class="set-example" id="set-example">' + exampleHtml(section.values, draft) + '</p>';
      if (field.needs && !section[field.needs]) return '';
      return fieldHtml(ctx, field, section.values, draft, opts);
    }).join('');
    var dirty = changesOf(FIELDS[page], section.values, draft).any;
    return intro + '<div class="card set-card">' + rows + after + '</div>' +
      saveBar(page, dirty, state(ctx.ui).busy, ctx.esc(sc.problems[page] || '')) + (page === 'memberships' ? plansHtml(ctx, sc) : '');
  }

  function connected(status, id) { return status.connections.some(function (row) { return row.id === id && row.connected; }); }

  var MONTHLY = { on: 'On', off: 'Off', paused: 'Paused with everything else', test: 'Trial runs only. Nobody is charged.' };
  function paymentStatus(status) {
    return '<div class="card set-card"><dl class="set-facts"><dt>Card and bank charging</dt><dd>' + (status.paused ? 'Paused at this school. The register cannot charge a card.' : status.charging ? 'On' : 'Off') + '</dd>' +
      '<dt>Monthly billing at this school</dt><dd>' + MONTHLY[status.monthlyBilling] + '</dd></dl>' +
      '<p class="set-help">Monthly billing, retry days, and the pause are in <a href="#billing-run">Billing run</a>.</p></div>';
  }

  /* ---- memberships for sale ---- */

  function planForm(ctx, plan) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var isNew = !plan.id;
    var pick = function (key, label, options) {
      return '<div class="set-row"><label for="set-plan-' + key + '">' + label + '</label><select id="set-plan-' + key + '" data-act="set-field" data-form="plan" data-key="' + key + '">' + options.map(function (row) {
        return '<option value="' + row[0] + '"' + (st.plan.draft[key] === row[0] ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
      }).join('') + '</select></div>';
    };
    return '<div class="card set-card"><h3>' + (isNew ? 'New membership' : 'Change ' + esc(plan.name)) + '</h3>' +
      (isNew ? pick('program', 'Program', PROGRAMS) + pick('interval', 'Bills', [['monthly', 'Every month'], ['every_4_weeks', 'Every 4 weeks']]) : '') +
      PLAN_FIELDS.map(function (field) { return fieldHtml(ctx, field, plan, st.plan.draft, { form: 'plan' }); }).join('') +
      (isNew ? '' : '<p class="set-help">A new name or price is for people who join from now on.' +
        (plan.members ? ' The ' + plan.members + ' on it now keep what they have.' : '') + '</p>') +
      '<p class="set-problem" id="set-problem" role="alert">' + esc(st.plan.problem || '') + '</p>' +
      '<div class="set-bar"><button type="button" class="big" data-act="set-plan-close">Cancel</button><button type="button" class="big primary" data-act="set-plan-save"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button></div></div>';
  }

  function plansHtml(ctx, sc) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var can = sc.body.can.money;
    var plans = sc.body.plans;
    if (st.plan && st.plan.school === sc.id) {
      var plan = st.plan.id ? plans.filter(function (row) { return row.id === st.plan.id; })[0] : NEW_PLAN;
      if (plan) return '<h2>Memberships for sale</h2>' + planForm(ctx, plan);
    }
    var list = function (rows) {
      return rows.map(function (row) {
        return '<li><span><strong>' + esc(row.name) + '</strong><span class="set-help">' + esc([row.programName, row.members === 1 ? '1 member' : row.members + ' members'].join(' · ')) + '</span></span>' +
          '<span class="set-price">' + money(row.priceCents) + ' ' + esc(INTERVALS[row.interval] || '') + '</span>' +
          (can ? '<button type="button" class="big" data-act="set-plan-edit" data-id="' + esc(row.id) + '" aria-label="Change ' + esc(row.name) + '">Change</button>' : '') + '</li>';
      }).join('');
    };
    var live = plans.filter(function (row) { return row.active; });
    var old = plans.filter(function (row) { return !row.active; });
    return '<div class="set-head"><h2>Memberships for sale</h2>' + (can ? '<button type="button" class="big" data-act="set-plan-edit">Add a membership</button>' : '') + '</div>' +
      '<div class="card set-card">' + (live.length ? '<ul class="set-list">' + list(live) + '</ul>' : '<p>Nothing is for sale at this school yet.</p>') + '</div>' +
      (old.length ? '<details class="set-more"><summary>Not for sale (' + old.length + ')</summary><div class="card set-card"><ul class="set-list">' + list(old) + '</ul></div></details>' : '');
  }
  var NEW_PLAN = { name: '', priceCents: null, active: true, publicSale: false, members: 0 };

  /* ---- staff access ---- */

  var NOT_ENFORCED = '<p class="set-note">These changes are saved but do not limit anyone yet. A person whose login is turned off here can still sign in and open what they open today, and adding someone here does not let them in yet.</p>';

  function schoolNames(ctx, ids) { return ids.length ? ids.map(ctx.school).join(', ') : 'All schools'; }

  function staffHtml(ctx) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    if (!st.staff) loadStaff(ctx);
    if (st.staff.status === 'loading') return '<p class="quiet">Loading staff…</p>';
    if (st.staff.status === 'error') return errorCard(ctx, st.staff.error, 'set-staff-retry');
    var body = st.staff.body;
    if (st.login) return loginForm(ctx, body);
    var row = function (person) {
      var on = body.accessKeys.filter(function (key) { return person.access[key.code]; }).map(function (key) { return key.label; });
      return '<li><span><strong>' + esc(person.name || person.email) + '</strong><span class="set-help">' + esc(person.email) + '</span>' +
        '<span class="set-help">' + esc([person.presetLabel || person.dashRoleLabel, person.schools.length || person.preset === 'owner' || person.firebaseRole === 'admin' ? schoolNames(ctx, person.schools) : 'No school yet'].join(' · ')) + '</span>' +
        '<span class="set-help">' + esc(on.length ? on.join(', ') : 'No extra access') + '</span></span>' +
        (person.canEdit ? '<button type="button" class="big" data-act="set-login-edit" data-id="' + esc(person.staffId) + '" aria-label="Change ' + esc(person.name || person.email) + '">Change</button>' : '') + '</li>';
    };
    var on = body.staff.filter(function (person) { return person.active; });
    var off = body.staff.filter(function (person) { return !person.active; });
    return '<div class="set-head"><p class="set-help">Who can sign in, which schools they see, and what they can open.</p>' +
      (body.writeEnabled ? '<button type="button" class="big" data-act="set-login-edit">Add a person</button>' : '') + '</div>' +
      (body.switchesEnforced ? '' : NOT_ENFORCED) +
      (body.writeEnabled ? '' : '<p class="set-note">Changing logins is turned off right now. You can look but not edit.</p>') +
      '<div class="card set-card"><ul class="set-list">' + on.map(row).join('') + '</ul></div>' +
      (off.length ? '<details class="set-more"><summary>Turned off (' + off.length + ')</summary><div class="card set-card"><ul class="set-list">' + off.map(row).join('') + '</ul></div></details>' : '');
  }

  function loginForm(ctx, body) {
    var esc = ctx.esc;
    var st = state(ctx.ui);
    var login = st.login;
    var presets = body.presets.filter(function (row) { return body.canAddOwner || row.code !== 'owner'; });
    var check = function (act, code, label, note, on, off) {
      return '<label class="set-switch"><span>' + esc(label) + (note ? '<span class="set-help">' + esc(note) + '</span>' : '') + '</span>' +
        '<input type="checkbox" role="switch" id="' + act + '-' + esc(code) + '" data-act="' + act + '" data-key="' + esc(code) + '"' + (on ? ' checked' : '') + (off ? ' disabled' : '') + '></label>';
    };
    return '<div class="card set-card"><h3>' + (login.staffId ? 'Change ' + esc(login.name || login.email) : 'Add a person') + '</h3>' + (body.switchesEnforced ? '' : NOT_ENFORCED) +
      '<div class="set-row"><label for="set-login-name">Name</label><span class="set-box"><input id="set-login-name" data-act="set-login" data-key="name" value="' + esc(login.name) + '"></span></div>' +
      (login.staffId ? '' : '<div class="set-row"><label for="set-login-email">Google email they sign in with</label><span class="set-box"><input id="set-login-email" type="email" autocomplete="off" data-act="set-login" data-key="email" value="' + esc(login.email) + '"></span></div>') +
      '<div class="set-row"><label for="set-login-preset">Role<span class="set-help">Fills in the switches below. You can change them after.</span></label><select id="set-login-preset" data-act="set-login" data-key="preset">' +
      presets.map(function (row) { return '<option value="' + esc(row.code) + '"' + (row.code === login.preset ? ' selected' : '') + '>' + esc(row.label) + '</option>'; }).join('') + '</select></div>' +
      '<h3>What they can open</h3>' + body.accessKeys.map(function (key) {
        return check('set-login-access', key.code, key.label, key.note, login.access[key.code], body.canGrant.indexOf(key.code) < 0);
      }).join('') +
      '<h3>Schools</h3>' + (login.preset === 'owner' ? '<p class="set-help">Pick none for every school.</p>' : '') + body.schools.map(function (id) {
        return check('set-login-school', id, ctx.school(id), '', login.schools.indexOf(id) >= 0, false);
      }).join('') +
      '<p class="set-problem" id="set-problem" role="alert">' + esc(login.problem || '') + '</p>' +
      '<div class="set-bar">' + (login.staffId ? '<button type="button" class="big' + (login.sure ? ' danger' : '') + '" data-act="set-login-off"' + (st.busy ? ' disabled' : '') + '>' +
        (login.active ? (login.sure ? 'Yes, turn off this login' : 'Turn off login') : 'Turn login back on') + '</button>' : '') +
      '<button type="button" class="big" data-act="set-login-close">Cancel</button><button type="button" class="big primary" data-act="set-login-save"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Saving…' : 'Save') + '</button></div></div>';
  }

  /* ---- history ---- */

  var HISTORY_NAMES = { plans: 'Memberships for sale', staff: 'Staff access' };
  function pageName(id) { return HISTORY_NAMES[id] || (MENU.filter(function (row) { return row[0] === id; })[0] || [0, id])[1]; }

  function historyValue(field, value) {
    if (value === null || value === '') return field && field.kind === 'limit' ? 'no limit' : 'nothing';
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    if (Array.isArray(value)) return value.join(', ') || 'none';
    if (!field) return String(value);
    var out = shown(field, value);
    if (field.kind === 'span') return out.n + ' ' + SPANS.filter(function (row) { return row[0] === out.unit; })[0][1].slice(0, out.n === '1' ? -1 : undefined);
    return (field.unit === '$' ? '$' : '') + out + (field.unit === '%' ? '%' : '');
  }

  var FACT_NAMES = { name: 'Name', active: 'Login', preset: 'Role', role: 'Sign-in type', dashRole: 'Dashboard role', homeSchool: 'Home school', schools: 'Schools' };

  function historyHtml(ctx, sc) {
    var esc = ctx.esc;
    if (!sc.history) loadHistory(ctx, sc);
    if (sc.history.status === 'loading') return '<p class="quiet">Loading history…</p>';
    if (sc.history.status === 'error') return errorCard(ctx, sc.history.error, 'set-history-retry');
    if (!sc.history.rows.length) return '<div class="card"><p>No setting has been changed here yet.</p></div>';
    return '<div class="card set-card"><ul class="set-list">' + sc.history.rows.map(function (row) {
      var fields = row.section === 'plans' ? PLAN_FIELDS : (FIELDS[row.section] || []);
      return '<li class="set-event"><span><strong>' + esc(pageName(row.section)) + (row.subject ? ' · ' + esc(row.subject) : '') + '</strong>' +
        row.changes.map(function (change) {
          var field = fields.filter(function (f) { return f.key === change.key; })[0];
          var label = field ? field.label : (row.section === 'staff' && FACT_NAMES[change.key]) || change.key;
          return '<span class="set-change">' + esc(label) + ': ' + esc(historyValue(field, change.from)) + ' → <b>' + esc(historyValue(field, change.to)) + '</b></span>';
        }).join('') + '<span class="set-help">' + esc(row.by || 'Unknown') + ' · ' + esc(ctx.when(row.at)) + '</span></span></li>';
    }).join('') + '</ul></div>';
  }

  /* ---- the page ---- */

  function link(text, href, label) {
    return '<div class="card set-card"><p>' + text + '</p><a class="big set-go" href="' + href + '">' + label + '</a></div>';
  }

  function unsaved(sc, page) {
    var section = sc && sc.body && sc.body.sections[page];
    return !!section && !!sc.drafts[page] && changesOf(FIELDS[page], section.values, sc.drafts[page]).any;
  }

  function body(ctx, page) {
    var sc = schoolState(ctx);
    if (!ctx.signedIn) return '<p class="quiet">Sign in to see settings.</p>';
    if (page === 'staff') return staffHtml(ctx);
    if (page === 'waivers') return link('Waiver wording and which waivers a student needs.', '#waivers', 'Open waivers');
    if (page === 'shop') return link('Items, prices, and stock. Sales tax is under Payments.', '#pos', 'Open the pro shop');
    if (page === 'import') return ctx.importHtml();
    if (!sc) {
      return '<div class="card set-card"><p>Settings are saved for one school at a time. Pick a school.</p><div class="set-schools">' + ctx.schools.filter(function (row) { return row.id !== 'all'; }).map(function (row) {
        return '<button type="button" class="big" data-act="set-school" data-id="' + ctx.esc(row.id) + '">' + ctx.esc(row.name) + '</button>';
      }).join('') + '</div></div>';
    }
    if (!sc.status) load(ctx, sc);
    if (page === 'history') return historyHtml(ctx, sc);
    if (sc.status === 'error') return errorCard(ctx, sc.error, 'set-retry');
    if (!sc.body) return '<p class="quiet">Loading settings…</p>';
    if (page === 'connections') {
      return '<div class="card set-card"><dl class="set-facts">' + sc.body.status.connections.map(function (row) {
        return '<dt>' + ctx.esc(row.name) + '</dt><dd>' + (row.connected ? 'Connected' : 'Not connected') + '</dd>';
      }).join('') + '</dl><p class="set-help">Connections are set up outside the CRM and are only shown here.</p></div>';
    }
    return sectionHtml(ctx, sc, page);
  }

  function page(ctx) {
    var st = state(ctx.ui);
    var sc = schoolState(ctx);
    // Only an owner can compare a GymDesk file.
    var menu = MENU.filter(function (row) { return row[0] !== 'import' || ctx.importHtml; });
    var here = menu.filter(function (row) { return row[0] === st.page; })[0] || menu[0];
    var place = here[0] === 'staff' || !sc ? '' : ' · ' + ctx.school(sc.id);
    return '<h1>Settings</h1><div class="set-desk"><nav class="set-menu" aria-label="Settings pages">' + menu.map(function (row) {
      var on = row[0] === here[0];
      return '<button type="button" data-act="set-page" data-id="' + row[0] + '"' + (on ? ' class="on" aria-current="page"' : '') + '>' + row[1] + (unsaved(sc, row[0]) ? '<i title="Not saved">•</i>' : '') + '</button>';
    }).join('') + '</nav>' +
      '<label class="set-picker">Page<select data-act="set-page-pick">' + menu.map(function (row) {
        return '<option value="' + row[0] + '"' + (row[0] === here[0] ? ' selected' : '') + '>' + row[1] + (unsaved(sc, row[0]) ? ' (not saved)' : '') + '</option>';
      }).join('') + '</select></label>' +
      '<section class="set-body" aria-labelledby="set-title"><h2 id="set-title">' + here[1] + ctx.esc(place) + '</h2>' + body(ctx, here[0]) + '</section></div>';
  }

  /** Links the old settings page used. */
  var OLD_PAGES = { tax: 'payments', billing: 'payments', bookings: 'booking', membership: 'memberships', absence: 'memberships', attendance: 'checkin', email: 'messages' };

  /** Coming in from a link or the gear reads everything again. Anything typed is kept. */
  function open(ui, id) {
    var st = state(ui);
    var page = OLD_PAGES[id] || id;
    if (MENU.some(function (row) { return row[0] === page; })) st.page = page;
    st.staff = null;
    st.login = null;
    Object.keys(st.schools).forEach(function (key) { st.schools[key].status = ''; st.schools[key].history = null; });
  }

  function go(ctx, id) {
    var st = state(ctx.ui);
    st.page = id;
    st.plan = null;
    st.login = null;
    if (id === 'staff' && !st.busy) st.staff = null;
    var sc = schoolState(ctx);
    if (id === 'history' && sc) sc.history = null;
    ctx.render();
    root.scrollTo(0, 0);
  }

  /* ---- saving ---- */

  function finish(ctx, res, done, failed) {
    var st = state(ctx.ui);
    st.busy = false;
    if (res.ok) { done(res.body); redraw(ctx); return; }
    failed(problem(res, res.offline ? 'Check the values before you try again.' : 'Nothing was saved.'));
    redraw(ctx);
  }

  function save(ctx, form) {
    var st = state(ctx.ui);
    var sc = schoolState(ctx);
    if (st.busy || !sc || !sc.body) return;
    var section = sc.body.sections[form];
    var out = changesOf(FIELDS[form], section.values, sc.drafts[form] || {});
    if (out.error) { sc.problems[form] = out.error; redraw(ctx); return; }
    if (!Object.keys(out.changes).length) return;
    st.busy = true;
    sc.problems[form] = '';
    redraw(ctx);
    ctx.api('/v1/settings/' + sc.id + '/' + form, { method: 'PATCH', body: { version: section.version, changes: out.changes } }).then(function (res) {
      finish(ctx, res, function (saved) {
        sc.body.sections[form] = saved.section;
        delete sc.drafts[form];
        sc.history = null;
        ctx.toast('ok', pageName(form) + ' saved.');
      }, function (text) {
        sc.problems[form] = text;
        // Somebody else saved first, or no answer came. Show what the server has now and keep what was typed.
        if (res.status === 409 || res.offline) load(ctx, sc);
      });
    });
  }

  function savePlan(ctx) {
    var st = state(ctx.ui);
    var sc = schoolState(ctx);
    if (st.busy || !st.plan || !sc) return;
    var plan = st.plan.id ? sc.body.plans.filter(function (row) { return row.id === st.plan.id; })[0] : NEW_PLAN;
    var out = changesOf(PLAN_FIELDS, plan, st.plan.draft);
    if (!st.plan.id && !out.error && (!out.changes.name || out.changes.priceCents == null)) out.error = 'A membership needs a name and a price.';
    if (out.error) { st.plan.problem = out.error; redraw(ctx); return; }
    if (!st.plan.id) { out.changes.program = st.plan.draft.program; out.changes.interval = st.plan.draft.interval; }
    else if (!Object.keys(out.changes).length) { st.plan = null; redraw(ctx); return; }
    st.busy = true;
    st.plan.problem = '';
    redraw(ctx);
    ctx.api('/v1/settings/' + sc.id + '/plans' + (st.plan.id ? '/' + st.plan.id : ''), {
      method: st.plan.id ? 'PATCH' : 'POST', body: { version: plan.version, changes: out.changes },
    }).then(function (res) {
      finish(ctx, res, function (saved) {
        st.plan = null;
        sc.history = null;
        load(ctx, sc);
        ctx.toast('ok', saved.plan.name + ' saved.' + (saved.keptMembers ? ' ' + saved.keptMembers + ' on the old one keep it.' : ''));
      }, function (text) {
        if (st.plan) st.plan.problem = text;
        if (res.status === 409 || res.offline) load(ctx, sc);
      });
    });
  }

  function editLogin(ctx, id) {
    var st = state(ctx.ui);
    var data = st.staff.body;
    var person = data.staff.filter(function (row) { return row.staffId === id; })[0];
    st.login = person
      ? { staffId: id, name: person.name || '', email: person.email, preset: person.preset || 'front_desk', access: Object.assign({}, person.access), schools: person.schools.slice(), active: person.active, touched: {} }
      : { name: '', email: '', preset: 'front_desk', access: presetAccess(data, 'front_desk'), schools: data.schools.length === 1 ? data.schools.slice() : [], active: true, touched: { preset: true, access: true, schools: true } };
  }

  /** The preset's switches, minus any this login cannot give. */
  function presetAccess(data, code) {
    var preset = data.presets.filter(function (row) { return row.code === code; })[0];
    var out = {};
    data.accessKeys.forEach(function (key) { out[key.code] = !!(preset && preset.access[key.code]) && data.canGrant.indexOf(key.code) >= 0; });
    return out;
  }

  function saveLogin(ctx) {
    var st = state(ctx.ui);
    var login = st.login;
    if (st.busy || !login) return;
    var owner = login.preset === 'owner';
    login.problem = !login.name.trim() ? 'Add a name.'
      : (!login.staffId && !/^\S+@\S+\.\S+$/.test(login.email.trim())) ? 'Add the email they sign in with.'
        : (!owner && !login.schools.length) ? 'Pick at least one school.' : '';
    if (login.problem) { redraw(ctx); return; }
    // Only what was touched goes out, so an untouched role is never rewritten.
    var send = { name: login.name.trim() };
    if (login.touched.preset) send.preset = login.preset;
    if (login.touched.preset || login.touched.access) send.access = login.access;
    if (login.touched.schools) {
      send.schools = login.schools;
      if (login.schools.length === 1) send.homeSchool = login.schools[0];
    }
    if (!login.staffId) send.email = login.email.trim();
    sendLogin(ctx, send);
  }

  /** Nothing else on the form goes with it, so a login with no name or school can still be turned off. */
  function turnLogin(ctx, on) {
    if (!state(ctx.ui).busy) sendLogin(ctx, { active: on });
  }

  function sendLogin(ctx, send) {
    var st = state(ctx.ui);
    var login = st.login;
    var enforced = st.staff.body.switchesEnforced;
    login.problem = '';
    st.busy = true;
    redraw(ctx);
    ctx.api('/v1/admin/staff' + (login.staffId ? '/' + login.staffId : ''), { method: login.staffId ? 'PATCH' : 'POST', body: send }).then(function (res) {
      finish(ctx, res, function (saved) {
        st.login = null;
        loadStaff(ctx);
        ctx.toast('ok', (saved.staff.name || saved.staff.email) + (!enforced ? ' saved. This does not limit anyone yet.' : saved.staff.active ? ' saved.' : ' can no longer sign in here.'));
      }, function (text) { if (st.login) st.login.problem = text; });
    });
  }

  /* ---- clicks and typing ---- */

  /** Returns true when it handled the click. */
  function handle(act, el, ctx) {
    if (String(act || '').indexOf('set-') !== 0) return false;
    var st = state(ctx.ui);
    var sc = schoolState(ctx);
    var id = el.getAttribute('data-id');
    if (act === 'set-page') go(ctx, id);
    else if (act === 'set-school') ctx.pickSchool(id);
    else if (act === 'set-retry') { load(ctx, sc); ctx.render(); }
    else if (act === 'set-history-retry') { sc.history = null; ctx.render(); }
    else if (act === 'set-staff-retry') { st.staff = null; ctx.render(); }
    else if (act === 'set-save') save(ctx, el.getAttribute('data-form'));
    else if (act === 'set-undo') { delete sc.drafts[el.getAttribute('data-form')]; sc.problems = {}; redraw(ctx); }
    else if (act === 'set-plan-edit') {
      st.plan = { school: sc.id, id: id, draft: id ? {} : { program: sc.id.indexOf('goninja') === 0 ? 'goninja' : 'taekwondo', interval: 'monthly', name: '', priceCents: '' } };
      redraw(ctx);
    }
    else if (act === 'set-plan-close') { st.plan = null; redraw(ctx); }
    else if (act === 'set-plan-save') savePlan(ctx);
    else if (act === 'set-login-edit') { editLogin(ctx, id); redraw(ctx); }
    else if (act === 'set-login-close') { st.login = null; redraw(ctx); }
    else if (act === 'set-login-save') saveLogin(ctx);
    else if (act === 'set-login-off') {
      if (st.login.active && !st.login.sure) { st.login.sure = true; redraw(ctx); }
      else turnLogin(ctx, !st.login.active);
    }
    else return isField(act);
    return true;
  }

  /** A box or switch is handled as it changes, not on the click that opened it. */
  function isField(act) { return /^set-(field|login|login-access|login-school|page-pick)$/.test(act); }

  /** Typing keeps the cursor: only the Save buttons and the worked example are touched. */
  function change(el, ctx, done) {
    var act = el.getAttribute && el.getAttribute('data-act');
    if (!isField(act)) return false;
    var st = state(ctx.ui);
    var key = el.getAttribute('data-key');
    var redrawNow = done && (el.type === 'checkbox' || el.tagName === 'SELECT');
    var value = el.type === 'checkbox' ? el.checked : el.value;
    if (act === 'set-page-pick') { if (done) go(ctx, value); return true; }
    if (act === 'set-field') {
      var form = el.getAttribute('data-form');
      var sc = schoolState(ctx);
      var draft = form === 'plan' ? st.plan.draft : (sc.drafts[form] = sc.drafts[form] || {});
      var part = el.getAttribute('data-part');
      if (part) {
        var field = FIELDS[form].filter(function (row) { return row.key === key; })[0];
        draft[key] = Object.assign({}, current(field, sc.body.sections[form].values, draft));
        draft[key][part] = value;
      } else draft[key] = value;
      if (form !== 'plan' && !redrawNow) paint(form, sc, draft);
    } else if (act === 'set-login') {
      st.login[key] = value;
      st.login.touched[key] = true;
      if (key === 'preset') st.login.access = presetAccess(st.staff.body, value);
    } else if (act === 'set-login-access') {
      st.login.access[key] = value;
      st.login.touched.access = true;
    } else {
      st.login.schools = st.login.schools.filter(function (row) { return row !== key; }).concat(value ? [key] : []);
      st.login.touched.schools = true;
    }
    if (redrawNow) redraw(ctx);
    return true;
  }

  function paint(form, sc, draft) {
    var doc = root.document;
    var values = sc.body.sections[form].values;
    var dirty = changesOf(FIELDS[form], values, draft).any;
    doc.querySelectorAll('.set-bar [data-form="' + form + '"]').forEach(function (button) { button.disabled = !dirty; });
    var example = doc.getElementById('set-example');
    if (example) example.innerHTML = exampleHtml(values, draft);
  }

  root.CrmSettingsDesk = { page: page, handle: handle, change: change, open: open };
})(typeof window !== 'undefined' ? window : globalThis);
