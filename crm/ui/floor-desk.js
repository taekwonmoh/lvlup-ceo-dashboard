/* Staff screens for door check-in, class roster, refunds, dunning, and the cutover console.
   Sample studio only. Nothing here is a live member, and nothing is charged. */
(function (root) {
  var VIEWS = [
    ['door', 'Door'],
    ['roster', 'Roster'],
    ['proshop', 'Pro shop'],
    ['refunds', 'Refunds'],
    ['dunning', 'Failed payments'],
    ['cutover', 'Cutover'],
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
    if (value === '#proshop' || value === '#pro-shop' || value === '#fulfillment' || value === '#inventory') return 'proshop';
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
      return '<div class="card"><strong>' + esc(personName(ctx, row.personId)) + '</strong>' + alertBadges(ctx, row.personId) + '<div class="meta">' + esc(ctx.school(row.school).name) + ' · ' + esc(row.at) + ' · ' + esc(row.source) + '</div><div>' + esc(row.status) + '</div></div>';
    }).join('') : '<p class="quiet">No sample arrivals at this school yet.</p>';
    return '<h1>Door check-in</h1><p class="lede">Mark a sample student here. The live recorder stays off, so this list is only the sample studio.</p>' +
      banner() +
      '<div class="card"><h2>Front desk script</h2><ol class="meta"><li>Find the student on the sample list.</li><li>Mark them here with a sample code.</li><li>A full class leaves them on the waitlist.</li><li>Money questions use Refunds and Failed payments. Nothing is charged.</li></ol></div>' +
      '<div class="card"><label>Sample code<input id="floor-door-code" autocomplete="off" value="' + esc(doorCode) + '" placeholder="sample-riley"></label>' +
      '<button type="button" class="big primary" data-act="floor-checkin">Mark here</button>' +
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
    var data0 = invData(ctx);
    var counts = data0.counts || {};
    var filters = [['all', 'All'], ['low', 'Low'], ['out', 'Out'], ['attention', 'Needs attention']].map(function (f) {
      var on = shopInvFilter === f[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="shop-inv-filter" data-id="' + f[0] + '">' + esc(f[1]) + '</button>';
    }).join('');
    var items = (data0.items || []).filter(function (it) {
      if (shopInvFilter === 'low') return it.stockStatus === 'low';
      if (shopInvFilter === 'out') return it.stockStatus === 'out';
      if (shopInvFilter === 'attention') return it.stockStatus === 'low' || it.stockStatus === 'out';
      return true;
    });
    var rows = items.length ? items.map(function (it) {
      var qty = it.stockQty == null ? 'Untracked' : (it.stockQty + ' in stock');
      return '<button type="button" class="rowbtn inv-row' + (it.stockStatus === 'out' ? ' out' : it.stockStatus === 'low' ? ' low' : '') + '" data-act="shop-inv-edit" data-id="' + esc(it.id) + '">' +
        '<span><strong>' + esc(it.name) + '</strong><span class="meta">' + esc((it.category || '') + ' · ' + ctx.money(it.priceCents) + ' · ' + qty) + '</span></span>' + stockBadge(it.stockStatus) + '</button>';
    }).join('') : '<p class="quiet">No items in this filter.</p>';
    return '<div class="kpis shop-counts"><div class="kpi"><span>Items</span><strong>' + (counts.total || 0) + '</strong></div>' +
      '<div class="kpi"><span>Low</span><strong>' + (counts.low || 0) + '</strong></div>' +
      '<div class="kpi"><span>Out</span><strong>' + (counts.out || 0) + '</strong></div></div>' +
      '<div class="split"><div class="chips">' + filters + '</div><button type="button" class="big primary" data-act="shop-inv-new">Add item</button></div>' +
      invForm(ctx) +
      '<div class="stack">' + rows + '</div>';
  }

  function proshopPage(ctx) {
    var esc = ctx.esc;
    var tabs = '<div class="segment cols-2" role="tablist" aria-label="Pro shop">' +
      '<button type="button" role="tab" class="' + (shopTab === 'board' ? 'on' : '') + '" data-act="shop-tab" data-tab="board" aria-selected="' + (shopTab === 'board' ? 'true' : 'false') + '">Fulfillment</button>' +
      '<button type="button" role="tab" class="' + (shopTab === 'inventory' ? 'on' : '') + '" data-act="shop-tab" data-tab="inventory" aria-selected="' + (shopTab === 'inventory' ? 'true' : 'false') + '">Inventory</button></div>';
    return '<h1>Pro shop</h1><p class="lede">Studio-pickup fulfillment and inventory. Preview only — nothing is charged.</p>' +
      banner() + tabs +
      (shopTab === 'inventory' ? proshopInventory(ctx) : proshopBoard(ctx));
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
      if (ctx.render) ctx.render();
      return true;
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
