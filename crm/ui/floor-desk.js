/* Staff screens for door check-in, class roster, refunds, dunning, and the cutover console.
   Sample studio only. Nothing here is a live member, and nothing is charged. */
(function (root) {
  var VIEWS = [
    ['door', 'Door'],
    ['roster', 'Roster'],
    ['refunds', 'Refunds'],
    ['dunning', 'Failed payments'],
    ['cutover', 'Cutover'],
  ];

  var view = 'door';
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

  var payments = [
    { id: 'pay-riley', personId: 'riley', school: 'waunakee', label: 'Core tuition', originalCents: 20900, transId: '9001001', invoice: 'SAMPLE-INV-1', refundedCents: 0 },
    { id: 'pay-quinn', personId: 'quinn', school: 'deforest', label: 'Core tuition', originalCents: 19900, transId: '9001002', invoice: 'SAMPLE-INV-2', refundedCents: 0 },
  ];

  var posted = [];

  var dunning = [
    { id: 'dun-quinn', personId: 'quinn', invoice: 'SAMPLE-INV-2', attempt: 2, status: 'open', next: 'In 3 days', membership: 'Active', note: 'Sample card on file expired. Nothing was charged from this screen.' },
    { id: 'dun-blake', personId: 'blake', invoice: 'SAMPLE-INV-3', attempt: 4, status: 'exhausted', next: 'None', membership: 'Past due', note: 'Sample ladder finished. The live retry run is not started here.' },
  ];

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
    if (value === '#cutover' || value === '#reconcile') return 'cutover';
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

  function personName(ctx, id) {
    var row = (ctx.people || []).filter(function (item) { return item.id === id; })[0];
    if (!row) return 'Sample student';
    return (row.first || '') + ' ' + (row.last || 'Sample');
  }

  function banner() {
    return '<div class="note" role="note">Sample studio. These names are not members. Live door check-in, booking, and charging stay off.</div>';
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
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong><div class="meta">' + esc(ctx.school(row.school).name) + ' · ' + esc(row.at) + ' · ' + esc(row.source) + '</div><div>' + esc(row.status) + '</div></div>';
    }).join('') : '<p class="quiet">No sample arrivals at this school yet.</p>';
    return '<h1>Door check-in</h1><p class="lede">Mark a sample student here. The live recorder stays off, so this list is only the sample studio.</p>' +
      banner() +
      '<div class="card"><h2>Front desk script</h2><ol class="meta"><li>Find the student on the sample list.</li><li>Mark them here with a sample code.</li><li>A full class leaves them on the waitlist.</li><li>Money questions use Refunds and Failed payments. Nothing is charged.</li></ol></div>' +
      '<div class="card"><label>Sample code<input id="floor-door-code" autocomplete="off" value="' + esc(doorCode) + '" placeholder="sample-riley"></label>' +
      '<button type="button" class="big primary" data-act="floor-checkin">Mark here</button>' +
      (doorMessage ? '<p class="meta">' + esc(doorMessage) + '</p>' : '') +
      '</div>' + list;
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
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong><div class="meta">' + esc(title) + '</div><div>' + esc(seat) + '</div>' + action + '</div>';
    }).join('') : '<p class="quiet">No sample bookings for this school today.</p>';
    return '<h1>Class roster</h1><p class="lede">Booked seats and the waitlist for the sample week. Promoting a waitlist name only changes this preview.</p>' + banner() + list;
  }

  function refundsPage(ctx) {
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
    return '<h1>Refunds and credits</h1><p class="lede">Enter the amount to refund. A smaller amount is a partial refund. The request is saved on this sample only, with the gateway left off.</p>' +
      banner() +
      '<div class="card"><label>Sample payment<select id="floor-refund-payment">' + options + '</select></label>' +
      '<label>Amount<input id="floor-refund-amount" inputmode="decimal" autocomplete="off" value="' + esc(refundAmount) + '" placeholder="50.00"></label>' +
      '<label>Reason<input id="floor-refund-reason" autocomplete="off" value="' + esc(refundReason) + '"></label>' +
      '<button type="button" class="big primary" data-act="floor-refund-save">Save sample refund</button>' +
      (refundMessage ? '<p class="meta">' + esc(refundMessage) + '</p>' : '') +
      '<p class="meta">Hook: buildRefundRequest posts kind refund, amountCents, and the original transaction id to /v1/account-adjustments. gateway is false.</p></div>' +
      history;
  }

  function dunningPage(ctx) {
    var esc = ctx.esc;
    var list = dunning.map(function (row) {
      var retry = row.status === 'open'
        ? '<button type="button" class="big" data-act="floor-dunning-retry" data-id="' + esc(row.id) + '">Record sample retry</button>'
        : '';
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong><div class="meta">' + esc(row.invoice) + ' · attempt ' + esc(row.attempt) + ' · ' + esc(row.status) + '</div><div class="meta">Next retry: ' + esc(row.next) + ' · ' + esc(row.membership) + '</div><p>' + esc(row.note) + '</p>' + retry + '</div>';
    }).join('');
    return '<h1>Failed payments</h1><p class="lede">The sample dunning queue. Open rows can take another sample retry. The live ladder is not run, and nothing is charged.</p>' + banner() + list;
  }

  function cutoverPage(ctx) {
    var esc = ctx.esc;
    var cards = [
      ['mig-validate', 'PASS', 'Sample counts match this studio. This is not a live import.'],
      ['par-reconcile', 'go', 'Sample recommendation. No amount was compared to a live draft.'],
      ['par-qbo', 'tie_out', 'Sample tie-out. QuickBooks was not called.'],
      ['Waiver coverage', '4 of 4', 'Every sample student on this desk has a sample waiver.'],
    ];
    return '<h1>Cutover console</h1><p class="lede">Finance-only sample of the validation and reconciliation reports. Front desk can read it. Nothing here is a live total.</p>' +
      banner() +
      cards.map(function (row) {
        return '<div class="card"><strong>' + esc(row[0]) + '</strong><div>' + esc(row[1]) + '</div><p class="meta">' + esc(row[2]) + '</p></div>';
      }).join('') +
      '<p class="meta">Reports: mig-validate, par-reconcile, par-qbo, and waiver coverage. This console does not load them from a database.</p>';
  }

  function page(ctx) {
    var esc = ctx.esc;
    var body = view === 'roster' ? rosterPage(ctx)
      : view === 'refunds' ? refundsPage(ctx)
      : view === 'dunning' ? dunningPage(ctx)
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
      if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'floor-checkin') {
      doorCode = readValue('floor-door-code').trim().toLowerCase();
      var personId = codes[doorCode];
      if (!personId) {
        doorMessage = 'That sample code is not on this desk. Try sample-riley.';
      } else if (arrivals.some(function (row) { return row.personId === personId; })) {
        doorMessage = personName(ctx, personId) + ' is already marked here.';
      } else {
        arrivals.unshift({ id: 'arr-' + personId, personId: personId, school: (ctx.schoolId && ctx.schoolId()) || 'waunakee', at: 'Just now', source: 'Sample code', status: 'Here' });
        doorMessage = personName(ctx, personId) + ' is marked here. The live check-in flag stays off.';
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
      refundMessage = (built.partial ? 'Partial refund' : 'Full refund') + ' saved on the sample. The gateway was not asked.';
      if (ctx.toast) ctx.toast('ok', refundMessage);
      else if (ctx.render) ctx.render();
      return true;
    }
    if (act === 'floor-dunning-retry') {
      var id = el.getAttribute('data-id');
      dunning.forEach(function (row) {
        if (row.id !== id || row.status !== 'open') return;
        row.attempt += 1;
        if (row.attempt >= 4) {
          row.status = 'exhausted';
          row.next = 'None';
          row.membership = 'Past due';
          row.note = 'Sample ladder finished. Nothing was charged.';
        } else {
          row.next = 'In 4 days';
          row.note = 'Sample retry recorded. The live ladder did not run.';
        }
      });
      if (ctx.toast) ctx.toast('ok', 'Sample retry recorded. Nothing was charged.');
      else if (ctx.render) ctx.render();
      return true;
    }
    return false;
  }

  root.CrmFloorDesk = {
    page: page,
    handle: handle,
    ownsHash: ownsHash,
    openHash: openHash,
    buildRefundRequest: buildRefundRequest,
    dollarsToCents: dollarsToCents,
    payments: function () { return payments.map(function (row) { return Object.assign({}, row); }); },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
