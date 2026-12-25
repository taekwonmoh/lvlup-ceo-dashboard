/* Staff screens for door check-in, class roster, refunds, dunning, and the cutover console.
   Sample studio only. Nothing here is a live member, and nothing is charged. */
(function (root) {
  var VIEWS = [
    ['door', 'Door'],
    ['roster', 'Roster'],
    ['proshop', 'Pro shop'],
    ['refunds', 'Refunds'],
    ['dunning', 'Failed payments'],
    ['rescue', 'Card rescue'],
    ['cutover', 'Getting ready'],
  ];

  var view = 'door';
  // Pro shop (preview). GET /v1/pro-shop/board + /v1/shop/inventory, live fallback.
  var shopTab = 'board';
  var shopMethod = 'studio_pickup';
  var shopInvFilter = 'all';
  var shopLiveBoard = null;
  var shopLiveInv = null;
  var shopForm = null; // { id?, sku, name, brand, category, priceDollars, stockQty, lowStockAt }
  var doorCode = '';
  var doorMessage = '';
  var refundAmount = '50.00';
  var refundReason = 'Sample partial refund';
  var refundMessage = '';
  var refundPick = 'pay-riley';

  var arrivals = [
    { id: 'arr-riley', personId: 'riley', school: 'waunakee', at: '4:05 PM', source: 'Front desk', status: 'Here' },
    { id: 'arr-casey', personId: 'casey', school: 'waunakee', at: '4:12 PM', source: 'Sample code', status: 'Here' },
  ];

  var codes = {
    'sample-riley': 'riley',
    'sample-casey': 'casey',
    'sample-avery': 'avery',
    'sample-quinn': 'quinn',
  };
  var names = { riley: 'riley', casey: 'casey', avery: 'avery', quinn: 'quinn' };

  var payments = [
    { id: 'pay-riley', personId: 'riley', school: 'waunakee', label: 'Core tuition', originalCents: 20900, transId: '9001001', invoice: 'SAMPLE-INV-1', refundedCents: 0 },
    { id: 'pay-quinn', personId: 'quinn', school: 'deforest', label: 'Core tuition', originalCents: 19900, transId: '9001002', invoice: 'SAMPLE-INV-2', refundedCents: 0 },
  ];

  var posted = [];

  var dunning = [
    { id: 'dun-quinn', personId: 'quinn', memberName: '', locationId: 'deforest', invoiceNumber: 'SAMPLE-INV-2', attempt: 1, status: 'open', nextRetryOn: '2026-12-16', membershipStatus: 'active', reason: 'Card expired', amountCents: 19900, lastNoticeAt: '2026-12-13T15:00:00Z' },
    { id: 'dun-blake', personId: 'blake', memberName: '', locationId: 'waunakee', invoiceNumber: 'SAMPLE-INV-3', attempt: 3, status: 'open', nextRetryOn: null, membershipStatus: 'past due', reason: 'Declined', amountCents: 18900, lastNoticeAt: '2026-12-20T15:00:00Z' },
  ];
  var liveFailed = null;
  var liveRescue = null;
  var rescueSchool = 'all';
  var rescueNoteId = '';
  var rescueSample = [
    { id: 'rsc-riley', memberName: 'Riley Sample', locationId: 'waunakee', schoolName: 'Waunakee', amountCents: 18900, declinedOn: '2026-12-15', declineReason: 'Card expired', retryLabel: '3-day retry scheduled · 2026-12-18', retryStatus: 'scheduled', linkSent: true, linkOpened: true, cardUpdatedAt: null, status: 'open' },
    { id: 'rsc-quinn', memberName: 'Quinn Sample', locationId: 'deforest', schoolName: 'DeForest', amountCents: 19900, declinedOn: '2026-12-12', declineReason: 'Declined', retryLabel: 'Needs follow-up', retryStatus: 'needs_followup', linkSent: false, linkOpened: false, cardUpdatedAt: null, status: 'open' },
    { id: 'rsc-avery', memberName: 'Avery Sample', locationId: 'goninjaW', schoolName: 'Go Ninja Waunakee', amountCents: 12900, declinedOn: '2026-12-16', declineReason: 'Insufficient funds', retryLabel: 'Retried', retryStatus: 'retried', linkSent: true, linkOpened: false, cardUpdatedAt: null, status: 'open' },
    { id: 'rsc-casey', memberName: 'Casey Sample', locationId: 'eastmad', schoolName: 'East Madison', amountCents: 17900, declinedOn: '2026-12-17', declineReason: 'Declined', retryLabel: '3-day retry scheduled · 2026-12-20', retryStatus: 'scheduled', linkSent: false, linkOpened: false, cardUpdatedAt: null, status: 'open' },
    { id: 'rsc-morgan', memberName: 'Morgan Sample', locationId: 'verona', schoolName: 'Verona', amountCents: 20900, declinedOn: '2026-12-14', declineReason: 'Card expired', retryLabel: 'Card updated · retry queued', retryStatus: 'queued', linkSent: true, linkOpened: true, cardUpdatedAt: '2026-12-18T15:00:00Z', status: 'card_updated' },
    { id: 'rsc-jamie', memberName: 'Jamie Sample', locationId: 'goninjaV', schoolName: 'Go Ninja Verona', amountCents: 11900, declinedOn: '2026-12-18', declineReason: 'Declined', retryLabel: '3-day retry scheduled · 2026-12-21', retryStatus: 'scheduled', linkSent: false, linkOpened: false, cardUpdatedAt: null, status: 'open' },
  ];

  function pullFailed(ctx) {
    if (!ctx.live || !ctx.token || !ctx.token() || !ctx.api) { liveFailed = null; return; }
    ctx.api('/v1/billing/failed-payments').then(function (res) {
      if (res.ok && res.body && res.body.payments) { liveFailed = res.body; if (ctx.render) ctx.render(); }
      else liveFailed = null;
    });
  }

  function pullRescue(ctx) {
    if (!ctx.live || !ctx.token || !ctx.token() || !ctx.api) { liveRescue = null; return; }
    var school = rescueSchool || 'all';
    ctx.api('/v1/billing/card-rescue?school=' + encodeURIComponent(school)).then(function (res) {
      if (res.ok && res.body && res.body.cases) { liveRescue = res.body; if (ctx.render) ctx.render(); }
      else liveRescue = null;
    });
  }

  function dollarsToCents(text) {
    var cleaned = String(text == null ? '' : text).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
    var parts = cleaned.split('.');
    var dollars = Number(parts[0]);
    var coins = Number((parts[1] || '').padEnd(2, '0').slice(0, 2) || '0');
    if (!Number.isInteger(dollars) || !Number.isInteger(coins)) return null;
    return dollars * 100 + coins;
  }

  /**
   * Body for POST /v1/account-adjustments. A smaller amountCents is a partial
   * refund. gateway stays false so this preview never asks for a gateway refund.
   */
  function buildRefundRequest(payment, amountText, reason) {
    if (!payment) return { ok: false, message: 'Pick a sample payment first.' };
    var amountCents = dollarsToCents(amountText);
    if (amountCents == null || amountCents <= 0) return { ok: false, message: 'Enter a refund amount in dollars and cents.' };
    var remaining = payment.originalCents - payment.refundedCents;
    if (amountCents > remaining) return { ok: false, message: 'A refund cannot exceed the amount still on that sample payment.' };
    var why = String(reason || '').trim();
    if (!why) return { ok: false, message: 'A reason is required.' };
    return {
      ok: true,
      partial: amountCents < payment.originalCents,
      body: {
        kind: 'refund',
        amountCents: amountCents,
        originalTransId: payment.transId,
        originalAmountCents: payment.originalCents,
        originalInvoiceNumber: payment.invoice,
        reason: why,
        category: 'refund',
        gateway: false,
        locationId: payment.school,
        memberId: payment.personId,
      },
    };
  }

  function viewForHash(hash) {
    var value = String(hash || '');
    if (value === '#roster' || value === '#waitlist') return 'roster';
    if (value === '#refunds' || value === '#credits') return 'refunds';
    if (value === '#dunning' || value === '#failed-payments') return 'dunning';
    if (value === '#card-rescue' || value === '#rescue') return 'rescue';
    if (value === '#cutover' || value === '#reconcile') return 'cutover';
    if (value === '#proshop' || value === '#pro-shop') return 'proshop';
    if (value === '#floor' || value === '#door' || value === '#checkin') return 'door';
    return '';
  }

  function ownsHash(hash) {
    return !!viewForHash(hash);
  }

  function openHash(hash) {
    var next = viewForHash(hash);
    if (!next) return false;
    view = next;
    return true;
  }

  function registrationBadge(ctx, id) {
    var row = (ctx.people || []).filter(function (item) { return item.id === id; })[0];
    var blocks = (row && row.registrationBlocks) || [];
    var html = '';
    if (blocks.indexOf('past_due') >= 0) html += '<span class="badge bad">Past due</span>';
    if (blocks.indexOf('no_payment_method') >= 0) html += '<span class="badge bad">No card</span>';
    return html;
  }

  function personName(ctx, id) {
    var row = (ctx.people || []).filter(function (item) { return item.id === id; })[0];
    if (!row) return 'Sample student';
    return (row.first || '') + ' ' + (row.last || 'Sample');
  }

  function banner() {
    return '<div class="note" role="note">Practice list. These are sample names. This screen does not check in a real member or charge a card.</div>';
  }

  function switcher(esc) {
    return '<div class="chips" role="tablist" aria-label="Floor">' + VIEWS.map(function (item) {
      var on = view === item[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" role="tab" data-act="floor-view" data-view="' + item[0] + '" aria-selected="' + (on ? 'true' : 'false') + '">' + esc(item[1]) + '</button>';
    }).join('') + '</div>';
  }

  function doorPage(ctx) {
    var esc = ctx.esc;
    var rows = arrivals.filter(function (row) { return !ctx.schoolId || ctx.schoolId() === 'all' || row.school === ctx.schoolId(); });
    var list = rows.length ? rows.map(function (row) {
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong>' + alertBadges(ctx, row.personId) + '<div class="meta">' + esc(ctx.school(row.school).name) + ' · ' + esc(row.at) + ' · ' + esc(row.source) + '</div><div>' + esc(row.status) + '</div></div>';
    }).join('') : '<p class="quiet">No sample arrivals at this school yet.</p>';
    return '<h1>Door check-in</h1><p class="lede">Look up a student and check them in. A full class leaves them on the waitlist.</p>' +
      banner() +
      '<div class="card"><label>Student name<input id="floor-door-code" autocomplete="off" value="' + esc(doorCode) + '" placeholder="Riley"></label>' +
      '<button type="button" class="big primary" data-act="floor-checkin">Check in</button>' +
      (doorMessage ? '<p class="meta">' + esc(doorMessage) + '</p>' : '') +
      '</div>' + list;
  }

  // Attendance-roster alerts (SPARK-style): per-person flags an instructor should see at a
  // glance. Live they come from GET /v1/roster/alerts (read-only, computed by
  // src/roster-alerts.ts); in this sample studio they are a small fixed map.
  var SAMPLE_ALERTS = {
    quinn: [{ kind: 'past_due', label: 'Past due' }],
    blake: [{ kind: 'expired', label: 'Membership expired' }, { kind: 'needs_note', label: 'See notes' }],
    riley: [{ kind: 'birthday', label: 'Birthday today' }],
  };
  var ALERT_TONE = { past_due: 'warn', expired: 'warn', birthday: 'ok', needs_note: '' };
  var ALERT_ICON = { past_due: '⚠️', expired: '⛔', birthday: '🎂', needs_note: '📝' };
  function alertBadges(ctx, personId) {
    var a = SAMPLE_ALERTS[personId] || [];
    if (!a.length) return '';
    return '<div class="roster-alerts">' + a.map(function (x) {
      return '<span class="badge ' + (ALERT_TONE[x.kind] || '') + '" title="' + ctx.esc(x.label) + '">' + (ALERT_ICON[x.kind] || '') + ' ' + ctx.esc(x.label) + '</span>';
    }).join('') + '</div>';
  }

  function rosterPage(ctx) {
    var esc = ctx.esc;
    var bookings = (ctx.store && ctx.store.bookings) || [];
    var classes = ctx.classesToday ? ctx.classesToday() : [];
    function klass(id) {
      return classes.filter(function (row) { return row.id === id; })[0] || null;
    }
    var rows = bookings.filter(function (row) {
      var cls = klass(row.classId);
      if (!cls) return true;
      return !ctx.schoolId || ctx.schoolId() === 'all' || cls.locationId === ctx.schoolId();
    });
    var list = rows.length ? rows.map(function (row) {
      var cls = klass(row.classId);
      var title = cls ? cls.title + ' · ' + ctx.school(cls.locationId).name : 'Sample class';
      var seat = row.status === 'waitlist' ? 'Waitlist' : 'Booked';
      var action = row.status === 'waitlist'
        ? '<button type="button" class="big" data-act="floor-promote" data-id="' + esc(row.classId) + '" data-person="' + esc(row.personId) + '">Move into class</button>'
        : '';
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong>' + registrationBadge(ctx, row.personId) + alertBadges(ctx, row.personId) + '<div class="meta">' + esc(title) + '</div><div>' + esc(seat) + '</div>' + action + '</div>';
    }).join('') : '<p class="quiet">No sample bookings for this school today.</p>';
    return '<h1>Class roster</h1><p class="lede">Booked seats and the waitlist for the sample week. Promoting a waitlist name only changes this preview.</p>' + banner() + list;
  }

  function refundsPage(ctx) {
    if (ctx.live) return '<h1>Refunds</h1><p class="lede">Refund a payment from the payment history.</p><a class="big primary" href="#transactions">Open transactions</a>';
    var esc = ctx.esc;
    var money = ctx.money;
    var options = payments.map(function (row) {
      var left = row.originalCents - row.refundedCents;
      return '<option value="' + esc(row.id) + '"' + (row.id === refundPick ? ' selected' : '') + '>' + esc(personName(ctx, row.personId)) + ' · ' + esc(row.label) + ' · ' + esc(money(left)) + ' left</option>';
    }).join('');
    var history = posted.length ? posted.map(function (row) {
      var kind = row.partial ? 'Partial refund' : 'Full refund';
      return '<div class="card"><strong>' + esc(kind) + ' · ' + esc(money(row.amountCents)) + '</strong><div class="meta">' + esc(personName(ctx, row.personId)) + ' · ' + esc(row.invoice) + ' · gateway not requested</div></div>';
    }).join('') : '<p class="quiet">No sample refund saved in this tab yet.</p>';
    return '<h1>Refunds and credits</h1><p class="lede">Enter the amount to refund. A smaller amount is a partial refund. The card is not refunded from this screen.</p>' +
      banner() +
      '<div class="card"><label>Sample payment<select id="floor-refund-payment">' + options + '</select></label>' +
      '<label>Amount<input id="floor-refund-amount" inputmode="decimal" autocomplete="off" value="' + esc(refundAmount) + '" placeholder="50.00"></label>' +
      '<label>Reason<input id="floor-refund-reason" autocomplete="off" value="' + esc(refundReason) + '"></label>' +
      '<button type="button" class="big primary" data-act="floor-refund-save">Save refund</button>' +
      (refundMessage ? '<p class="meta">' + esc(refundMessage) + '</p>' : '') +
      '<p class="meta">This saves the refund on this screen. The card is not refunded.</p></div>' +
      history;
  }

  function failedSource() {
    return liveFailed && liveFailed.payments ? liveFailed.payments : dunning;
  }

  function failedName(ctx, row) {
    if (row.memberName) return row.memberName;
    if (row.personId) return personName(ctx, row.personId);
    return 'Member';
  }

  function dunningPage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var rows = failedSource();
    var live = !!(liveFailed && liveFailed.payments);
    var list = rows.length ? rows.map(function (row) {
      var next = row.nextRetryOn || 'None';
      var notice = row.lastNoticeAt ? String(row.lastNoticeAt).slice(0, 10) : 'Not sent';
      var amount = row.amountCents == null ? '' : money(row.amountCents);
      var openProfile = row.memberId
        ? '<button type="button" class="big" data-act="profile-open" data-id="' + esc(row.memberId) + '">Open profile</button>'
        : (row.personId ? '<button type="button" class="big" data-act="profile-open" data-id="' + esc(row.personId) + '">Open profile</button>' : '');
      var actions = row.status === 'open'
        ? '<div class="profile-actions"><button type="button" class="big primary" data-act="floor-dunning-retry" data-id="' + esc(row.id) + '">Retry now</button>' +
          '<button type="button" class="big" data-act="floor-dunning-resolve" data-id="' + esc(row.id) + '">Mark resolved</button>' +
          openProfile + '</div>'
        : openProfile;
      return '<div class="card"><strong>' + esc(failedName(ctx, row)) + '</strong>' +
        '<div class="meta">' + esc(amount) + (row.reason ? ' · ' + esc(row.reason) : '') + '</div>' +
        '<div class="meta">Attempt ' + esc(row.attempt) + ' · Next retry ' + esc(next) + '</div>' +
        '<div class="meta">Last notice ' + esc(notice) + ' · ' + esc(row.membershipStatus || '') + '</div>' +
        actions + '</div>';
    }).join('') : '<p class="quiet">No failed payments.</p>';
    var note = live
      ? '<div class="note" role="note">These are open failed payments. Retry now does not charge a card from this screen.</div>'
      : banner();
    return '<h1>Failed payments</h1><p class="lede">Cards that did not go through. Retry, mark resolved, or open the profile. Nothing is charged from this screen.</p>' +
      (root.CrmPaymentChecks ? root.CrmPaymentChecks.chargesHtml(ctx) + root.CrmPaymentChecks.tasksHtml(ctx) : '') +
      (root.CrmPlanDesk ? root.CrmPlanDesk.dueHtml(ctx) : '') +
      // Never sample names next to real charges.
      (ctx.live && !live ? '<p class="quiet">Loading failed payments. If this stays here, refresh the page.</p>' : note + list);
  }

  function rescueSource() {
    if (liveRescue && liveRescue.cases) return liveRescue.cases;
    return rescueSample;
  }

  function rescuePage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var schools = [
      ['all', 'All Schools'],
      ['waunakee', 'Waunakee'],
      ['verona', 'Verona'],
      ['eastmad', 'East Madison'],
      ['deforest', 'DeForest'],
      ['goninjaW', 'Go Ninja Waunakee'],
      ['goninjaV', 'Go Ninja Verona'],
    ];
    var chips = schools.map(function (item) {
      return '<button type="button" class="chip' + (rescueSchool === item[0] ? ' on' : '') + '" data-act="rescue-school" data-school="' + item[0] + '">' + esc(item[1]) + '</button>';
    }).join('');
    var rows = rescueSource().filter(function (row) {
      return rescueSchool === 'all' || row.locationId === rescueSchool;
    }).slice().sort(function (a, b) {
      return String(a.declinedOn || '').localeCompare(String(b.declinedOn || ''));
    });
    var list = rows.length ? rows.map(function (row) {
      var amount = row.amountCents == null ? '' : money(row.amountCents);
      var link = row.linkOpened ? 'Opened' : (row.linkSent ? 'Sent' : 'Not sent');
      var retryReady = !!(row.cardUpdatedAt || row.status === 'card_updated' || row.retryStatus === 'queued');
      return '<div class="card rescue-row"><strong>' + esc(row.memberName || 'Family') + '</strong> <span class="badge">' + esc(row.schoolName || row.locationId) + '</span>' +
        '<div class="meta">' + esc(amount) + ' · ' + esc(row.declinedOn || '') + (row.declineReason ? ' · ' + esc(row.declineReason) : '') + '</div>' +
        '<div class="meta">' + esc(row.retryLabel || row.retryStatus || '') + ' · Link ' + esc(link) + '</div>' +
        '<div class="profile-actions">' +
        '<button type="button" class="big" data-act="rescue-copy" data-id="' + esc(row.id) + '">Copy Update Link</button>' +
        '<button type="button" class="big" data-act="rescue-send" data-id="' + esc(row.id) + '">Send Rescue Link</button>' +
        '<button type="button" class="big" data-act="rescue-note" data-id="' + esc(row.id) + '">Log Follow-Up Note</button>' +
        '<button type="button" class="big" data-act="rescue-resolve" data-id="' + esc(row.id) + '">Mark Resolved</button>' +
        '<button type="button" class="big" data-act="rescue-paid" data-id="' + esc(row.id) + '">Mark Paid</button>' +
        (retryReady ? '<button type="button" class="big primary" data-act="rescue-retry" data-id="' + esc(row.id) + '">Retry Draft</button>' : '') +
        '</div>' +
        (rescueNoteId === row.id ? '<label>Follow-up note<input id="rescue-note" maxlength="1000"></label><button type="button" class="big primary" data-act="rescue-note-save" data-id="' + esc(row.id) + '">Save note</button>' : '') +
        '</div>';
    }).join('') : '<p class="quiet">No declined drafts need rescue.</p>';
    var live = !!(liveRescue && liveRescue.cases);
    var note = live
      ? '<div class="note" role="note">Open declined drafts. Sending a link stays off while delivery flags are off. Retry does not charge from this screen.</div>'
      : '<div class="note" role="note">Sample queue for phone and iPad. Names are fixtures. Nothing is charged or sent. Open <a href="card-rescue.html?sample=1">the parent update page</a> or <a href="card-rescue-staff.html">the compact staff preview</a>.</div>';
    return '<h1>Declined card rescue</h1><p class="lede">Declined tuition drafts across the schools. Copy a one-tap update link, send it when delivery is on, or log a follow-up.</p>' +
      note + '<div class="chips" role="tablist" aria-label="Schools">' + chips + '</div>' + list;
  }

  function cutoverPage(ctx) {
    var esc = ctx.esc;
    var cards = [
      ['Student counts', 'Looks good', 'The practice counts match this studio. This is not a live import.'],
      ['Billing check', 'Ready to review', 'A practice recommendation. No live amount was compared.'],
      ['Bookkeeping check', 'Ready to review', 'A practice tie-out. QuickBooks was not called.'],
      ['Waivers', '4 of 4', 'Every sample student on this desk has a sample waiver.'],
    ];
    return '<h1>Getting ready to switch</h1><p class="lede">A practice checklist for the move off the old system. Nothing here is a live total.</p>' +
      banner() +
      cards.map(function (row) {
        return '<div class="card"><strong>' + esc(row[0]) + '</strong><div>' + esc(row[1]) + '</div><p class="meta">' + esc(row[2]) + '</p></div>';
      }).join('');
  }

  /* ---- Pro shop: fulfillment board + inventory (preview/sample) ---- */

  var BOARD_COLS = [
    ['ordered', 'Needs fulfilling'],
    ['partially_ready', 'Partially ready'],
    ['ready_for_pickup', 'Ready for pickup'],
    ['backorder', 'Backorder'],
    ['picked_up', 'Picked up'],
  ];

  var shopOrders = [
    { id: 'po-1', memberId: 'riley', locationId: 'waunakee', fulfillmentMethod: 'studio_pickup', fulfillmentStatus: 'ordered', lines: [{ name: 'LVLUP Team Tee', variant: 'YM', qty: 1, backordered: false }], backorderedLines: 0 },
    { id: 'po-2', memberId: 'casey', locationId: 'verona', fulfillmentMethod: 'studio_pickup', fulfillmentStatus: 'partially_ready', lines: [{ name: 'Sparring gloves', variant: 'M', qty: 1, backordered: false }, { name: 'Headgear', variant: 'L', qty: 1, backordered: true }], backorderedLines: 1 },
    { id: 'po-3', memberId: 'avery', locationId: 'eastmad', fulfillmentMethod: 'studio_pickup', fulfillmentStatus: 'ready_for_pickup', lines: [{ name: 'LVLUP Hoodie', variant: 'AS', qty: 1, backordered: false }], backorderedLines: 0 },
    { id: 'po-4', memberId: 'quinn', locationId: 'deforest', fulfillmentMethod: 'studio_pickup', fulfillmentStatus: 'backorder', lines: [{ name: 'Weapons case', variant: '', qty: 1, backordered: true }], backorderedLines: 1 },
    { id: 'po-5', memberId: 'riley', locationId: 'waunakee', fulfillmentMethod: 'studio_pickup', fulfillmentStatus: 'picked_up', lines: [{ name: 'Water bottle', variant: '', qty: 2, backordered: false }], backorderedLines: 0 },
  ];

  var ADVANCE = {
    ordered: { to: 'ready_for_pickup', label: 'Mark ready' },
    partially_ready: { to: 'ready_for_pickup', label: 'Mark ready' },
    ready_for_pickup: { to: 'picked_up', label: 'Mark picked up' },
    backorder: { to: 'ready_for_pickup', label: 'Stock arrived · ready' },
  };

  var shopInventory = [
    { id: 'inv-1', sku: 'lvlup-tee', name: 'LVLUP Team Tee', brand: 'lvlup', category: 'Apparel', priceCents: 2200, stockStatus: 'in', stockQty: 42, lowStockAt: 5 },
    { id: 'inv-2', sku: 'spar-gloves', name: 'Sparring gloves', brand: 'lvlup', category: 'Gear', priceCents: 3900, stockStatus: 'low', stockQty: 3, lowStockAt: 5 },
    { id: 'inv-3', sku: 'headgear', name: 'Headgear', brand: 'lvlup', category: 'Gear', priceCents: 4900, stockStatus: 'out', stockQty: 0, lowStockAt: 4 },
    { id: 'inv-4', sku: 'ninja-band', name: 'Go Ninja Wristband', brand: 'goninja', category: 'Apparel', priceCents: 900, stockStatus: 'in', stockQty: 60, lowStockAt: 8 },
    { id: 'inv-5', sku: 'water-bottle', name: 'Water bottle', brand: 'shared', category: 'Accessories', priceCents: 1500, stockStatus: 'low', stockQty: 4, lowStockAt: 6 },
  ];

  function inScope(ctx, locationId) {
    var scope = ctx.schoolId ? ctx.schoolId() : 'all';
    return !scope || scope === 'all' || scope === locationId;
  }

  function boardData(ctx) {
    if (shopLiveBoard && ctx.live) return shopLiveBoard;
    var orders = shopOrders.filter(function (o) { return inScope(ctx, o.locationId); });
    var counts = { needs_fulfilling: 0, backorder: 0, partially_ready: 0, ready_for_pickup: 0, picked_up: 0, total: orders.length };
    orders.forEach(function (o) {
      if (o.fulfillmentStatus === 'ordered') counts.needs_fulfilling++;
      else if (counts[o.fulfillmentStatus] != null) counts[o.fulfillmentStatus]++;
    });
    return { counts: counts, orders: orders, charges: false, preview: true, sample: true };
  }

  function invData(ctx) {
    if (shopLiveInv && ctx.live) return shopLiveInv;
    var items = shopInventory.slice();
    var counts = { total: items.length, tracked: items.length, low: 0, out: 0 };
    items.forEach(function (it) { if (it.stockStatus === 'low') counts.low++; if (it.stockStatus === 'out') counts.out++; });
    return { items: items, counts: counts, charges: false, preview: true, sample: true };
  }

  function pullShop(ctx) {
    if (!ctx.live || !ctx.token || !ctx.token() || !ctx.api) { shopLiveBoard = null; shopLiveInv = null; return; }
    var scope = ctx.schoolId ? ctx.schoolId() : 'all';
    var q = scope && scope !== 'all' ? '&locationId=' + encodeURIComponent(scope) : '';
    ctx.api('/v1/pro-shop/board?method=' + encodeURIComponent(shopMethod) + q).then(function (res) {
      if (res.ok && res.body && res.body.orders) { shopLiveBoard = res.body; if (ctx.render) ctx.render(); }
      else shopLiveBoard = null;
    });
    ctx.api('/v1/shop/inventory' + (shopInvFilter === 'all' ? '' : '?status=' + encodeURIComponent(shopInvFilter))).then(function (res) {
      if (res.ok && res.body && res.body.items) { shopLiveInv = res.body; if (ctx.render) ctx.render(); }
      else shopLiveInv = null;
    });
  }

  function orderCard(ctx, order) {
    var esc = ctx.esc;
    var who = personName(ctx, order.memberId);
    var lines = (order.lines || []).map(function (l) {
      return '<li>' + esc(l.name + (l.variant ? ' · ' + l.variant : '') + ' × ' + l.qty) + (l.backordered ? ' <span class="badge backorder">Backorder</span>' : '') + '</li>';
    }).join('');
    var adv = ADVANCE[order.fulfillmentStatus];
    var action = adv
      ? '<button type="button" class="big" data-act="shop-advance" data-id="' + esc(order.id) + '" data-to="' + esc(adv.to) + '">' + esc(adv.label) + '</button>'
      : '';
    return '<article class="card shop-order"><div class="split"><strong>' + esc(who) + '</strong><span class="meta">' + esc(ctx.school(order.locationId).name) + '</span></div>' +
      '<ul class="shop-lines">' + lines + '</ul>' + action + '</article>';
  }

  function proshopBoard(ctx) {
    var esc = ctx.esc;
    var data0 = boardData(ctx);
    var counts = data0.counts || {};
    var pills = '<div class="kpis shop-counts">' +
      '<div class="kpi"><span>Needs fulfilling</span><strong>' + (counts.needs_fulfilling || 0) + '</strong></div>' +
      '<div class="kpi"><span>Ready for pickup</span><strong>' + (counts.ready_for_pickup || 0) + '</strong></div>' +
      '<div class="kpi"><span>Backorder</span><strong>' + (counts.backorder || 0) + '</strong></div>' +
      '<div class="kpi"><span>Picked up</span><strong>' + (counts.picked_up || 0) + '</strong></div></div>';
    var cols = BOARD_COLS.map(function (col) {
      var rows = (data0.orders || []).filter(function (o) { return o.fulfillmentStatus === col[0]; });
      var body = rows.length ? rows.map(function (o) { return orderCard(ctx, o); }).join('') : '<p class="quiet">None.</p>';
      return '<div class="shop-col s-' + esc(col[0]) + '"><h3 class="shop-col-head">' + esc(col[1]) + ' <span class="chip-count">' + rows.length + '</span></h3>' + body + '</div>';
    }).join('');
    return pills + '<div class="shop-board">' + cols + '</div>';
  }

  function stockBadge(status) {
    if (status === 'out') return '<span class="badge out">Out of stock</span>';
    if (status === 'low') return '<span class="badge low">Low stock</span>';
    if (status === 'in') return '<span class="badge in">In stock</span>';
    return '';
  }

  function invForm(ctx) {
    if (!shopForm) return '';
    var esc = ctx.esc;
    var f = shopForm;
    var editing = !!f.id;
    var brandOpt = function (v, label) { return '<option value="' + esc(v) + '"' + (f.brand === v ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    return '<form class="card inv-form" data-inv-form="1"><h3>' + (editing ? 'Edit item' : 'New item') + '</h3>' +
      '<label>Name<input id="inv-name" value="' + esc(f.name || '') + '" placeholder="LVLUP Team Tee" autocomplete="off"></label>' +
      (editing ? '' : '<label>SKU<input id="inv-sku" value="' + esc(f.sku || '') + '" placeholder="lvlup-tee" autocomplete="off"></label>') +
      '<div class="inv-grid"><label>Brand<select id="inv-brand">' + brandOpt('lvlup', 'LVLUP') + brandOpt('goninja', 'Go Ninja') + brandOpt('shared', 'Shared') + '</select></label>' +
      '<label>Category<input id="inv-category" value="' + esc(f.category || 'Apparel') + '" autocomplete="off"></label></div>' +
      '<div class="inv-grid"><label>Price, dollars<input id="inv-price" inputmode="decimal" value="' + esc(f.priceDollars || '') + '" placeholder="22.00"></label>' +
      '<label>Stock qty<input id="inv-stock" inputmode="numeric" value="' + esc(f.stockQty == null ? '' : f.stockQty) + '" placeholder="24"></label>' +
      '<label>Low at<input id="inv-low" inputmode="numeric" value="' + esc(f.lowStockAt == null ? '5' : f.lowStockAt) + '" placeholder="5"></label></div>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="shop-inv-save">' + (editing ? 'Save item' : 'Add item') + '</button>' +
      '<button type="button" class="big" data-act="shop-inv-cancel">Cancel</button></div>' +
      '<p class="meta">Preview only. Writes POST /v1/shop/inventory when live. Nothing is charged.</p></form>';
  }

  function proshopInventory(ctx) {
    var esc = ctx.esc;
    return '<div class="card"><h2>Inventory is in the Pro Shop</h2><p>Every item, the count at each school, and stock changes live on the Pro Shop page.</p>' +
      '<button type="button" class="big primary" data-act="open-pos" data-pos-tab="inventory">Open Pro Shop inventory</button></div>';
  }

  function proshopPage(ctx) {
    var esc = ctx.esc;
    var tabs = '<div class="segment cols-2" role="tablist" aria-label="Pro shop">' +
      '<button type="button" role="tab" class="' + (shopTab === 'board' ? 'on' : '') + '" data-act="shop-tab" data-tab="board" aria-selected="' + (shopTab === 'board' ? 'true' : 'false') + '">Fulfillment</button>' +
      '<button type="button" role="tab" class="' + (shopTab === 'inventory' ? 'on' : '') + '" data-act="shop-tab" data-tab="inventory" aria-selected="' + (shopTab === 'inventory' ? 'true' : 'false') + '">Inventory</button></div>';
    var fulfillmentLink = '<div class="card"><h2>Orders are in the Pro Shop</h2><p>Items to order, sizes, and pickups live on the Pro Shop page.</p>' +
      '<button type="button" class="big primary" data-act="open-pos" data-pos-tab="fulfillment">Open Pro Shop orders</button></div>';
    return '<h1>Pro shop</h1><p class="lede">Orders and inventory are on the Pro Shop page. Nothing is charged from here.</p>' +
      banner() + tabs +
      (shopTab === 'inventory' ? proshopInventory(ctx) : fulfillmentLink);
  }

  function stockStatusFor(qty, lowAt) {
    if (qty == null) return null;
    if (qty <= 0) return 'out';
    if (qty <= (lowAt == null ? 5 : lowAt)) return 'low';
    return 'in';
  }

  function saveInventory(ctx) {
    var name = readValue('inv-name').trim();
    var sku = (shopForm && shopForm.id) ? shopForm.sku : readValue('inv-sku').trim().toLowerCase();
    var brand = readValue('inv-brand') || 'lvlup';
    var category = readValue('inv-category').trim() || 'Apparel';
    var priceDollars = readValue('inv-price');
    var stockRaw = readValue('inv-stock').trim();
    var lowRaw = readValue('inv-low').trim();
    if (!name) { if (ctx.toast) ctx.toast('bad', 'A name is required.'); return; }
    if (!shopForm.id && !/^[a-z0-9-]{3,40}$/.test(sku)) { if (ctx.toast) ctx.toast('bad', 'SKU must be 3–40 lowercase letters, numbers, or hyphens.'); return; }
    var priceCents = dollarsToCents(priceDollars);
    if (priceCents == null) { if (ctx.toast) ctx.toast('bad', 'Enter a price in dollars.'); return; }
    var stockQty = stockRaw === '' ? null : Math.max(0, parseInt(stockRaw, 10) || 0);
    var lowStockAt = lowRaw === '' ? 5 : Math.max(0, parseInt(lowRaw, 10) || 0);
    var payload = { name: name, brand: brand, category: category, priceCents: priceCents, fulfillmentModes: ['studio_pickup'], variants: [], stockQty: stockQty, lowStockAt: lowStockAt };
    if (shopForm.id) payload.id = shopForm.id; else payload.sku = sku;
    if (!ctx.live || !ctx.token || !ctx.token()) {
      if (shopForm.id) {
        shopInventory.forEach(function (it) {
          if (it.id !== shopForm.id) return;
          it.name = name; it.brand = brand; it.category = category; it.priceCents = priceCents;
          it.stockQty = stockQty; it.lowStockAt = lowStockAt; it.stockStatus = stockStatusFor(stockQty, lowStockAt);
        });
      } else {
        shopInventory.unshift({ id: 'inv-' + Date.now(), sku: sku, name: name, brand: brand, category: category, priceCents: priceCents, stockQty: stockQty, lowStockAt: lowStockAt, stockStatus: stockStatusFor(stockQty, lowStockAt) });
      }
      shopForm = null;
      shopLiveInv = null;
      if (ctx.toast) ctx.toast('ok', 'Saved to the sample catalog. Nothing was charged.');
      else if (ctx.render) ctx.render();
      return;
    }
    ctx.api('/v1/shop/inventory', { method: 'POST', body: payload }).then(function (res) {
      if (res.ok || res.status === 201) { shopForm = null; if (ctx.toast) ctx.toast('ok', 'Saved to the catalog. Nothing was charged.'); pullShop(ctx); }
      else if (ctx.toast) ctx.toast('bad', 'The sandbox did not accept that item. Nothing was charged.');
    });
  }

  function page(ctx) {
    var esc = ctx.esc;
    var body = view === 'roster' ? rosterPage(ctx)
      : view === 'proshop' ? proshopPage(ctx)
      : view === 'refunds' ? refundsPage(ctx)
      : view === 'dunning' ? dunningPage(ctx)
      : view === 'rescue' ? rescuePage(ctx)
      : view === 'cutover' ? cutoverPage(ctx)
      : doorPage(ctx);
    return switcher(esc) + body;
  }

  function readValue(id) {
    var node = typeof document !== 'undefined' ? document.getElementById(id) : null;
    return node ? node.value : '';
  }

  function handle(act, el, ctx) {
    if (act === 'floor-view') {
      view = el.getAttribute('data-view') || 'door';
      if (view === 'proshop') pullShop(ctx);
      if (view === 'dunning') pullFailed(ctx);
      if (view === 'rescue') pullRescue(ctx);
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rescue-school') {
      rescueSchool = el.getAttribute('data-school') || 'all';
      if (ctx.live) pullRescue(ctx);
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rescue-copy' || act === 'rescue-send' || act === 'rescue-note' || act === 'rescue-note-save' || act === 'rescue-resolve' || act === 'rescue-paid' || act === 'rescue-retry') {
      return handleRescue(act, el, ctx);
    }
    if (act === 'shop-tab') {
      shopTab = el.getAttribute('data-tab') || 'board';
      shopForm = null;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'shop-inv-filter') {
      shopInvFilter = el.getAttribute('data-id') || 'all';
      if (ctx.live) pullShop(ctx);
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'shop-advance') {
      var oid = el.getAttribute('data-id');
      var to = el.getAttribute('data-to');
      if (!ctx.live || !ctx.token || !ctx.token()) {
        shopOrders.forEach(function (o) { if (o.id === oid) o.fulfillmentStatus = to; });
        shopLiveBoard = null;
        if (ctx.toast) ctx.toast('ok', 'Order advanced on the sample board. Nothing was charged.');
        else if (ctx.render) ctx.render();
        return true;
      }
      ctx.api('/v1/pro-shop/orders/' + encodeURIComponent(oid) + '/fulfillment', { method: 'PATCH', body: { status: to } }).then(function (res) {
        if (res.ok) { if (ctx.toast) ctx.toast('ok', 'Order advanced. Nothing was charged.'); pullShop(ctx); }
        else if (ctx.toast) ctx.toast('bad', 'The sandbox did not accept that change. Nothing was charged.');
      });
      return true;
    }
    if (act === 'shop-inv-new') {
      shopForm = { sku: '', name: '', brand: 'lvlup', category: 'Apparel', priceDollars: '', stockQty: '', lowStockAt: 5 };
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'shop-inv-edit') {
      var iid = el.getAttribute('data-id');
      var item = invData(ctx).items.filter(function (it) { return it.id === iid; })[0];
      if (item) {
        shopForm = { id: item.id, sku: item.sku, name: item.name, brand: item.brand, category: item.category, priceDollars: (item.priceCents / 100).toFixed(2), stockQty: item.stockQty == null ? '' : item.stockQty, lowStockAt: item.lowStockAt == null ? 5 : item.lowStockAt };
      }
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'shop-inv-cancel') { shopForm = null; if (ctx.render) ctx.render(); return true; }
    if (act === 'shop-inv-save') {
      saveInventory(ctx);
      return true;
    }
    if (act === 'floor-checkin') {
      doorCode = readValue('floor-door-code').trim().toLowerCase();
      var personId = codes[doorCode];
      if (!personId) personId = names[doorCode];
      if (!personId) {
        doorMessage = 'No student matches that. Try a first name, like Riley.';
      } else if (arrivals.some(function (row) { return row.personId === personId; })) {
        doorMessage = personName(ctx, personId) + ' is already checked in.';
      } else {
        arrivals.unshift({ id: 'arr-' + personId, personId: personId, school: (ctx.schoolId && ctx.schoolId()) || 'waunakee', at: 'Just now', source: 'Front desk', status: 'Here' });
        doorMessage = personName(ctx, personId) + ' is checked in on this practice list.';
      }
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'floor-promote') {
      var classId = el.getAttribute('data-id');
      var who = el.getAttribute('data-person');
      var bookings = (ctx.store && ctx.store.bookings) || [];
      bookings.forEach(function (row) {
        if (row.classId === classId && row.personId === who && row.status === 'waitlist') row.status = 'booked';
      });
      if (ctx.save) ctx.save();
      if (ctx.toast) ctx.toast('ok', 'Moved into the sample class. No booking was written to a server.');
      return true;
    }
    if (act === 'floor-refund-save') {
      refundPick = readValue('floor-refund-payment') || refundPick;
      refundAmount = readValue('floor-refund-amount');
      refundReason = readValue('floor-refund-reason');
      var payment = payments.filter(function (row) { return row.id === refundPick; })[0];
      var built = buildRefundRequest(payment, refundAmount, refundReason);
      if (!built.ok) {
        refundMessage = built.message;
        if (ctx.render) ctx.render();
        return true;
      }
      payment.refundedCents += built.body.amountCents;
      posted.unshift({
        personId: payment.personId,
        invoice: payment.invoice,
        amountCents: built.body.amountCents,
        partial: built.partial,
      });
      refundMessage = (built.partial ? 'Partial refund' : 'Full refund') + ' saved on this screen. The card was not refunded.';
      if (ctx.toast) ctx.toast('ok', refundMessage);
      else if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'floor-dunning-retry' || act === 'floor-dunning-resolve') {
      var id = el.getAttribute('data-id');
      var resolving = act === 'floor-dunning-resolve';
      if (ctx.live && ctx.api && /^[0-9a-f-]{36}$/i.test(String(id || ''))) {
        ctx.api('/v1/billing/failed-payments/' + encodeURIComponent(id) + (resolving ? '/resolve' : '/retry'), { method: 'POST', body: {} }).then(function (res) {
          if (res.ok) {
            if (ctx.toast) ctx.toast('ok', resolving ? 'Marked resolved. Nothing was charged.' : 'Retry is set for today. Nothing was charged.');
            pullFailed(ctx);
          } else if (ctx.toast) ctx.toast('bad', 'That update was not saved. Nothing was charged.');
        });
        return true;
      }
      dunning.forEach(function (row) {
        if (row.id !== id || row.status !== 'open') return;
        if (resolving) { row.status = 'resolved'; row.nextRetryOn = null; return; }
        row.attempt += 1;
        row.nextRetryOn = 'today';
        row.reason = 'Retry recorded here. A card was not charged.';
      });
      if (ctx.toast) ctx.toast('ok', resolving ? 'Marked resolved on this practice list. Nothing was charged.' : 'Retry recorded. Nothing was charged.');
      else if (ctx.render) ctx.render();
      return true;
    }
    return false;
  }

  function handleRescue(act, el, ctx) {
    var id = el.getAttribute('data-id');
    var live = !!(ctx.live && ctx.api && ctx.token && ctx.token() && /^[0-9a-f-]{36}$/i.test(String(id || '')));
    if (act === 'rescue-note') {
      rescueNoteId = id;
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rescue-copy') {
      if (live) {
        ctx.api('/v1/billing/card-rescue/' + encodeURIComponent(id) + '/link', { method: 'POST', body: {} }).then(function (res) {
          var path = res.ok && res.body && res.body.link ? (res.body.link.url || res.body.link.path) : '';
          if (path && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(path);
          if (ctx.toast) ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'Update link copied. Nothing was charged.' : 'The link was not created.');
        });
        return true;
      }
      var sampleUrl = (typeof location !== 'undefined' ? location.origin + location.pathname.replace(/staff\.html.*/, 'card-rescue.html?sample=1') : 'card-rescue.html?sample=1');
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(sampleUrl);
      if (ctx.toast) ctx.toast('ok', 'Sample update link copied. Nothing was charged.');
      return true;
    }
    if (act === 'rescue-send') {
      if (live) {
        ctx.api('/v1/billing/card-rescue/' + encodeURIComponent(id) + '/send', { method: 'POST', body: {} }).then(function (res) {
          var disabled = res.body && res.body.disabled;
          if (ctx.toast) ctx.toast(res.ok && !disabled ? 'ok' : 'bad', disabled ? 'Delivery is off. Nothing was sent.' : (res.ok ? 'Rescue send finished. Check the flags if nothing arrived.' : 'The rescue link was not sent.'));
          pullRescue(ctx);
        });
        return true;
      }
      if (ctx.toast) ctx.toast('ok', 'Sample send stays off. Nothing was sent.');
      return true;
    }
    if (act === 'rescue-note-save') {
      var note = readValue('rescue-note');
      if (live) {
        ctx.api('/v1/billing/card-rescue/' + encodeURIComponent(id) + '/note', { method: 'POST', body: { note: note } }).then(function (res) {
          rescueNoteId = '';
          if (ctx.toast) ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'Follow-up note saved.' : 'The note was not saved.');
          pullRescue(ctx);
        });
        return true;
      }
      rescueSample.forEach(function (row) { if (row.id === id) row.followupNote = note; });
      rescueNoteId = '';
      if (ctx.toast) ctx.toast('ok', 'Sample note saved on this screen.');
      else if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rescue-resolve' || act === 'rescue-paid') {
      if (live) {
        ctx.api('/v1/billing/card-rescue/' + encodeURIComponent(id) + '/resolve', { method: 'POST', body: { paid: act === 'rescue-paid' } }).then(function (res) {
          if (ctx.toast) ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? 'Marked closed. Nothing was charged.' : 'That update was not saved.');
          pullRescue(ctx);
        });
        return true;
      }
      rescueSample = rescueSample.filter(function (row) { return row.id !== id; });
      if (ctx.toast) ctx.toast('ok', 'Removed from the sample queue. Nothing was charged.');
      else if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'rescue-retry') {
      if (live) {
        ctx.api('/v1/billing/card-rescue/' + encodeURIComponent(id) + '/retry', { method: 'POST', body: {} }).then(function (res) {
          if (ctx.toast) ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? ((res.body && res.body.message) || 'Retry set. Nothing was charged.') : 'Retry needs an updated card.');
          pullRescue(ctx);
        });
        return true;
      }
      if (ctx.toast) ctx.toast('ok', 'Sample retry recorded. Nothing was charged.');
      return true;
    }
    return true;
  }

  root.CrmFloorDesk = {
    page: page,
    pullFailed: pullFailed,
    pullRescue: pullRescue,
    handle: handle,
    ownsHash: ownsHash,
    openHash: openHash,
    buildRefundRequest: buildRefundRequest,
    dollarsToCents: dollarsToCents,
    payments: function () { return payments.map(function (row) { return Object.assign({}, row); }); },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
