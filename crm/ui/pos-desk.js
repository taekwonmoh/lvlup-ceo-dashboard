/* Staff POS register and Pro Shop inventory.
   Sample catalog only until Live mode loads /v1/shop/inventory.
   Live, a sale takes the money first and then moves stock. Card on file charges the
   saved method shown (POST /v1/pos/charge). Cash and checks are recorded as income
   (POST /v1/pos/manual-payment). Preview does neither. */
(function (root) {
  var SCHOOLS = [
    ['waunakee', 'Waunakee'],
    ['eastmad', 'East Madison'],
    ['verona', 'Verona'],
    ['deforest', 'DeForest'],
    ['goninjaW', 'Go Ninja Waunakee'],
    ['goninjaV', 'Go Ninja Verona'],
  ];
  var REASONS = [
    ['received', 'Received'],
    ['sold', 'Sold'],
    ['damaged', 'Damaged'],
    ['transfer', 'Transfer'],
    ['adjust', 'Adjust'],
  ];
  var SAMPLE_PROMO = { code: 'TEAM10', kind: 'percent', percent: 10, amountCents: null };

  var SEED = [
    {
      id: 'pos-tee', sku: 'lvlup-tee', name: 'LVLUP Team Tee', brand: 'lvlup', category: 'Apparel',
      description: 'Soft cotton team tee for demos and events.', priceCents: 2200, costCents: 900,
      lowStockAt: 4,
      variants: [
        { label: 'YM / Navy', size: 'YM', color: '#1e3a8a' },
        { label: 'AS / White', size: 'AS', color: '#f8fafc' },
      ],
      stockQty: 18,
      locations: [
        { locationId: 'waunakee', qty: 6 }, { locationId: 'eastmad', qty: 4 },
        { locationId: 'verona', qty: 3 }, { locationId: 'deforest', qty: 2 },
        { locationId: 'goninjaW', qty: 2 }, { locationId: 'goninjaV', qty: 1 },
      ],
    },
    {
      id: 'pos-belt', sku: 'rank-belt', name: 'Rank belt', brand: 'lvlup', category: 'Uniforms',
      description: 'A replacement belt for the student rank.', priceCents: 1500, costCents: 400,
      lowStockAt: 2,
      variants: [
        { label: 'Yellow', size: '', color: '#eab308', rank: 'Yellow' },
        { label: 'Green', size: '', color: '#16a34a', rank: 'Green' },
      ],
      stockQty: 14,
      locations: [
        { locationId: 'waunakee', qty: 4 }, { locationId: 'eastmad', qty: 3 },
        { locationId: 'verona', qty: 3 }, { locationId: 'deforest', qty: 2 },
        { locationId: 'goninjaW', qty: 1 }, { locationId: 'goninjaV', qty: 1 },
      ],
    },
    {
      id: 'pos-spar', sku: 'sparring-kit', name: 'Sparring Gear Kit', brand: 'shared', category: 'Training & Sparring',
      description: 'Headgear, hand and foot gear sold as one kit.', priceCents: 8900, costCents: null,
      lowStockAt: 2,
      variants: [
        { label: 'Youth', size: 'Youth' },
        { label: 'Adult', size: 'Adult' },
      ],
      stockQty: 7,
      locations: [
        { locationId: 'waunakee', qty: 1 }, { locationId: 'eastmad', qty: 2 },
        { locationId: 'verona', qty: 0 }, { locationId: 'deforest', qty: 2 },
        { locationId: 'goninjaW', qty: 1 }, { locationId: 'goninjaV', qty: 1 },
      ],
    },
    {
      id: 'pos-gift', sku: 'giftcard-25', name: 'Gift Card · $25', brand: 'shared', category: 'Gift Cards',
      description: 'A shop gift card. Not stock-tracked.', priceCents: 2500, costCents: null,
      lowStockAt: 0, variants: [], stockQty: null, locations: [],
    },
  ];

  var DESK_STATUSES = [
    ['needs_ordering', 'Needs ordering'],
    ['ordered', 'Ordered'],
    ['received', 'Received'],
    ['ready_for_pickup', 'Ready for pickup'],
    ['picked_up', 'Picked up'],
    ['canceled', 'Canceled'],
  ];
  var MISC_CATS = [
    ['', 'No category'],
    ['event', 'Event'],
    ['private_lesson', 'Private lesson'],
    ['replacement_card', 'Replacement card'],
    ['other', 'Other'],
  ];
  var SEED_DESK = [
    { id: 'desk-tee', buyerName: 'Riley Sample', itemName: 'LVLUP Team Tee', variant: 'YM / Navy', locationId: 'waunakee', soldOn: '2026-12-11', status: 'needs_ordering', note: 'Sold with none of this size on the shelf.', kind: 'sold_short', qty: 1, itemId: 'pos-tee', actor: 'Front desk', statusAt: '2026-12-11' },
    { id: 'desk-belt', buyerName: 'Guest', itemName: 'Rank belt', variant: 'Yellow', locationId: 'verona', soldOn: '2026-12-10', status: 'ordered', note: 'Size on order.', kind: 'size', qty: 1, itemId: 'pos-belt', actor: 'Front desk', statusAt: '2026-12-10' },
    { id: 'desk-spar', buyerName: 'Avery Sample', itemName: 'Sparring Gear Kit', variant: 'Youth', locationId: 'eastmad', soldOn: '2026-12-09', status: 'received', note: 'Special order arrived.', kind: 'special', qty: 1, itemId: 'pos-spar', actor: 'Front desk', statusAt: '2026-12-09' },
    { id: 'desk-uni', buyerName: 'Riley Sample', itemName: 'Student uniform', variant: 'YS', locationId: 'deforest', soldOn: '2026-12-08', status: 'ready_for_pickup', note: 'Waiting at the desk.', kind: 'uniform', qty: 1, itemId: '', actor: 'Front desk', statusAt: '2026-12-08' },
    { id: 'desk-camp', buyerName: 'Guest', itemName: 'Camp shirt', variant: 'AS', locationId: 'goninjaW', soldOn: '2026-12-01', status: 'picked_up', note: '', kind: 'event', qty: 1, itemId: '', actor: 'Front desk', statusAt: '2026-12-02' },
    { id: 'desk-bo', buyerName: 'Avery Sample', itemName: 'Bo staff', variant: '5 foot', locationId: 'goninjaV', soldOn: '2026-12-02', status: 'canceled', note: 'Family changed the order.', kind: 'special', qty: 1, itemId: '', actor: 'Front desk', statusAt: '2026-12-03' },
  ];

  var view = 'register';
  var productQuery = '';
  var memberQuery = '';
  var invQuery = '';
  var invFilter = 'all';
  var cart = [];
  var buyer = { kind: 'guest', id: '' };
  var promoCode = '';
  var payMethod = 'cash';
  var saleSchool = '';
  var receipt = null;
  var liveDeskBoot = typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true;
  var items = liveDeskBoot ? [] : cloneItems(SEED);
  var liveItems = liveDeskBoot ? [] : null;
  var liveSales = liveDeskBoot ? [] : null;
  var liveSalesTotal = 0;
  var liveKey = '';
  var liveShopState = liveDeskBoot ? 'idle' : '';
  var liveShopError = '';
  var SEED_SKUS = {
    'uniform-dobok': true,
    'sparring-kit': true,
    'bo-staff': true,
    'lvlup-hoodie': true,
    'goninja-grip-socks': true,
  };
  var itemForm = null;
  var adjustForm = null;
  var picks = {};
  var promos = liveDeskBoot ? [] : [SAMPLE_PROMO];
  var saleNote = '';
  var deskLines = liveDeskBoot ? [] : cloneItems(SEED_DESK);
  var deskFilter = 'open';
  var deskSchool = 'all';
  var deskSelected = {};
  var miscOpen = false;
  var miscDraft = null;
  var miscAgreed = '';
  // One number per sale. The server charges a number once, so a second tap cannot charge twice.
  var saleKey = '';
  var saleBusy = false;
  /** 'charge' or 'cash' after an answer that does not say whether the money moved. 'charged' when an earlier try already took it. */
  var saleUnsure = '';
  /** The buyer's saved methods at the school making the sale. */
  var saved = null;
  var savedId = '';

  function cloneItems(rows) {
    return JSON.parse(JSON.stringify(rows));
  }

  function sampleItems() {
    return cloneItems(SEED);
  }

  function reset() {
    shopTax = null;
    view = 'register';
    productQuery = '';
    memberQuery = '';
    invQuery = '';
    invFilter = 'all';
    cart = [];
    buyer = { kind: 'guest', id: '' };
    promoCode = '';
    payMethod = 'cash';
    saleSchool = '';
    receipt = null;
    miscDraft = null;
    clearSaleState();
    clearSaved();
    items = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : sampleItems();
    liveItems = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : null;
    liveKey = '';
    liveShopState = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? 'idle' : '';
    liveShopError = '';
    itemForm = null;
    adjustForm = null;
    picks = {};
    promos = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : [SAMPLE_PROMO];
    saleNote = '';
    deskLines = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : cloneItems(SEED_DESK);
    deskFilter = 'open';
    deskSchool = 'all';
    deskSelected = {};
    miscOpen = false;
  }

  function liveDeskNow() {
    return typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true;
  }

  function gymdeskCatalog(rows) {
    var list = Array.isArray(rows) ? rows : [];
    return list.filter(function (item) {
      if (!item) return false;
      if (SEED_SKUS[item.sku] && !item.gymdeskProductId) return false;
      return true;
    });
  }

  var STANDARD_CATEGORIES = ['Uniforms', 'Apparel', 'Weapons', 'Training & Sparring', 'Gear Bags', 'Accessories & Gifts', 'Gift Cards'];
  var KEEP_CATEGORY = '__keep__';

  function sanitizeSku(raw, fallbackName) {
    var source = String(raw == null ? '' : raw).trim() || String(fallbackName || '').trim();
    var sku = source.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (sku.length > 40) sku = sku.slice(0, 40).replace(/-+$/g, '');
    if (sku.length < 3) sku = ('item-' + sku).replace(/-+$/g, '').slice(0, 40);
    return sku;
  }

  function categoryChoices(current) {
    var seen = {};
    var out = [];
    function add(cat) {
      var name = String(cat || '').trim();
      if (!name || seen[name]) return;
      seen[name] = true;
      out.push(name);
    }
    STANDARD_CATEGORIES.forEach(add);
    books().forEach(function (item) { add(item && item.category); });
    add(current);
    return out;
  }

  function mergedVariants(existing, size, color, rank) {
    var list = Array.isArray(existing) ? existing.slice() : [];
    if (!(size || color || rank)) return list;
    var first = list[0];
    var label = [size, rank].filter(Boolean).join(' ') || variantLabel(first) || 'One size';
    var variant = { label: label };
    if (size) variant.size = size;
    if (color) variant.color = color;
    if (rank) variant.rank = rank;
    if (!list.length) return [variant];
    return [variant].concat(list.slice(1));
  }

  function books() {
    if (liveDeskNow()) return gymdeskCatalog(liveItems || []);
    return liveItems || items;
  }

  function photoSrc(item) {
    var url = String((item && (item.photoUrl || item.photo_url)) || '').trim();
    return /^https?:\/\//i.test(url) ? url : '';
  }

  function thumbHtml(item, esc) {
    var src = photoSrc(item);
    if (src) return '<img class="pos-thumb" alt="" src="' + esc(src) + '" onerror="this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'pos-thumb pos-thumb-fallback\'}))">';
    return '<span class="pos-thumb pos-thumb-fallback" aria-hidden="true"></span>';
  }

  function schoolName(id) {
    var row = SCHOOLS.filter(function (s) { return s[0] === id; })[0];
    return row ? row[1] : id;
  }

  function variantLabel(variant) {
    if (!variant) return '';
    if (typeof variant === 'string') return variant;
    return variant.label || [variant.size, variant.color, variant.rank].filter(Boolean).join(' / ');
  }

  function variantSummary(item) {
    return (item.variants || []).map(variantLabel).filter(Boolean).join(', ');
  }

  function locQty(item, locationId) {
    var row = (item.locations || []).filter(function (l) { return l.locationId === locationId; })[0];
    return row ? row.qty : null;
  }

  function unassigned(item) {
    if (item.stockQty == null) return null;
    var sum = (item.locations || []).reduce(function (n, row) { return n + row.qty; }, 0);
    return item.stockQty - sum;
  }

  function locationStatus(qty, lowAt) {
    if (qty == null) return null;
    var low = lowAt == null ? 5 : lowAt;
    if (qty <= 0) return 'out';
    if (qty <= low) return 'low';
    return 'in';
  }

  function itemNeedsAttention(item) {
    if (item.stockQty == null && !(item.locations || []).length) return false;
    if (locationStatus(item.stockQty, item.lowStockAt) === 'low' || locationStatus(item.stockQty, item.lowStockAt) === 'out') return true;
    return (item.locations || []).some(function (row) {
      var status = locationStatus(row.qty, item.lowStockAt);
      return status === 'low' || status === 'out';
    });
  }

  function findPromo(code) {
    var key = String(code || '').trim().toUpperCase();
    if (!key) return null;
    return promos.filter(function (row) { return String(row.code).toUpperCase() === key; })[0] || null;
  }

  function quoteCart(lines, promo) {
    var subtotal = (lines || []).reduce(function (sum, line) {
      return sum + (Number(line.priceCents) || 0) * (Number(line.qty) || 1);
    }, 0);
    var discount = 0;
    if (promo && subtotal > 0) {
      if (promo.kind === 'percent') {
        var pct = Math.max(0, Math.min(100, Number(promo.percent) || 0));
        discount = Math.min(subtotal, Math.floor((subtotal * pct) / 100));
      } else if (promo.kind === 'fixed') {
        discount = Math.min(subtotal, Math.max(0, Math.round(Number(promo.amountCents) || 0)));
      }
    }
    return { subtotalCents: subtotal, discountCents: discount, totalCents: subtotal - discount, charged: false };
  }

  function onHand(item, locationId) {
    if (!item || (item.stockQty == null && !(item.locations || []).length)) return null;
    var row = (item.locations || []).filter(function (l) { return l.locationId === locationId; })[0];
    if (row) return row.qty;
    if (!(item.locations || []).length) return item.stockQty;
    var pool = unassigned(item);
    return pool > 0 ? pool : 0;
  }

  /** Sell only what the school has. The rest is a fulfillment line. Untracked items are not queued. */
  function planSale(source, locationId, lines) {
    var next = cloneItems(source);
    var short = [];
    var i;
    for (i = 0; i < (lines || []).length; i += 1) {
      var line = lines[i];
      var item = next.filter(function (row) { return row.id === line.itemId; })[0];
      if (!item) return { ok: false, items: source, short: [], error: 'Unknown item.' };
      var have = onHand(item, locationId);
      var qty = line.qty || 1;
      if (have == null) continue;
      var take = Math.min(Math.max(0, have), qty);
      if (take > 0) {
        var applied = applyStockMove(item, { reason: 'sold', locationId: locationId, qty: take });
        if (!applied.ok) return { ok: false, items: source, short: [], error: applied.error || 'Not enough on hand.' };
        if (!applied.skipped) {
          item.stockQty = applied.stockQty;
          item.locations = applied.locations;
        }
      }
      if (qty > take) {
        short.push({
          itemId: item.id,
          name: item.name,
          variant: line.variant || '',
          qty: qty - take,
          kind: item.category === 'Uniforms' ? 'uniform' : 'sold_short',
        });
      }
    }
    return { ok: true, items: next, short: short, error: '' };
  }

  function deskStatusLabel(status) {
    var row = DESK_STATUSES.filter(function (pair) { return pair[0] === status; })[0];
    return row ? row[1] : status;
  }

  function deskOpen(status) {
    return status !== 'picked_up' && status !== 'canceled';
  }

  function deskCounts(lines) {
    var counts = { open: 0 };
    DESK_STATUSES.forEach(function (pair) { counts[pair[0]] = 0; });
    (lines || []).forEach(function (line) {
      counts[line.status] = (counts[line.status] || 0) + 1;
      if (deskOpen(line.status)) counts.open += 1;
    });
    return counts;
  }

  function applyDeskStatuses(lines, ids, status, actor, at) {
    var want = {};
    (ids || []).forEach(function (id) { want[id] = true; });
    var received = [];
    var next = (lines || []).map(function (line) {
      if (!want[line.id] || !deskOpen(line.status) || line.status === status) return line;
      if (status === 'received' && line.itemId) {
        received.push({ itemId: line.itemId, locationId: line.locationId, qty: line.qty || 1 });
      }
      return {
        id: line.id, buyerName: line.buyerName, itemName: line.itemName, variant: line.variant,
        locationId: line.locationId, soldOn: line.soldOn, status: status, note: line.note, kind: line.kind,
        qty: line.qty, itemId: line.itemId, actor: actor, statusAt: at,
      };
    });
    return { lines: next, received: received };
  }

  function miscRevenue(cat, locationId) {
    var gn = String(locationId || '').indexOf('goninja') === 0;
    if (cat === 'event') return gn ? 'gn_events' : 'events';
    if (cat === 'private_lesson') return 'private_lessons';
    return gn ? 'gn_retail' : 'retail';
  }

  function buyerLabel(ctx) {
    if (buyer.kind !== 'member') return 'Guest';
    var row = people(ctx).filter(function (p) { return p.id === buyer.id; })[0];
    return row ? (row.first + ' ' + row.last) : 'Guest';
  }

  /**
   * Same rules as crm/src/pos-stock.ts applyStockMove, for the sample register.
   * Returns { ok, error, stockQty, locations, skipped }. Never charges.
   */
  function applyStockMove(item, spec) {
    var reason = spec.reason;
    var locationId = spec.locationId;
    var locations = (item.locations || []).map(function (row) { return { locationId: row.locationId, qty: row.qty }; });
    var stockQty = item.stockQty;
    var untracked = stockQty == null && locations.length === 0;
    if (untracked && (reason === 'sold' || reason === 'damaged' || reason === 'transfer')) {
      return { ok: true, skipped: true, stockQty: null, locations: [], error: '' };
    }
    function readQty(id) {
      var row = locations.filter(function (l) { return l.locationId === id; })[0];
      return row ? row.qty : 0;
    }
    function writeQty(id, qty) {
      if (qty < 0) return false;
      locations = locations.filter(function (l) { return l.locationId !== id; });
      locations.push({ locationId: id, qty: qty });
      return true;
    }
    function positive() {
      var qty = Number(spec.qty);
      if (!isFinite(qty) || Math.floor(qty) !== qty || qty <= 0 || qty > 9999) return null;
      return qty;
    }
    if (reason === 'transfer') {
      var toId = spec.toLocationId;
      var moveQty = positive();
      if (!toId || toId === locationId) return { ok: false, error: 'Pick a different school.', skipped: false };
      if (!moveQty) return { ok: false, error: 'Quantity must be a whole number from 1 to 9999.', skipped: false };
      if (!locations.length) return { ok: false, error: 'Split this item onto schools before transferring.', skipped: false };
      if (readQty(locationId) < moveQty) return { ok: false, error: 'That school does not have enough on hand.', skipped: false };
      writeQty(locationId, readQty(locationId) - moveQty);
      writeQty(toId, readQty(toId) + moveQty);
      return { ok: true, skipped: false, stockQty: stockQty, locations: locations, error: '' };
    }
    if (reason === 'adjust') {
      var delta = Number(spec.delta);
      if (!isFinite(delta) || Math.floor(delta) !== delta || delta === 0 || Math.abs(delta) > 9999) {
        return { ok: false, error: 'Enter a stock change other than zero.', skipped: false };
      }
      if (stockQty == null) stockQty = locations.reduce(function (n, row) { return n + row.qty; }, 0);
      if (!locations.length) {
        if (stockQty + delta < 0) return { ok: false, error: 'That would take stock below zero.', skipped: false };
        return { ok: true, skipped: false, stockQty: stockQty + delta, locations: [], error: '' };
      }
      if (readQty(locationId) + delta < 0) return { ok: false, error: 'That school does not have enough on hand.', skipped: false };
      writeQty(locationId, readQty(locationId) + delta);
      return { ok: true, skipped: false, stockQty: stockQty + delta, locations: locations, error: '' };
    }
    var qty = positive();
    if (!qty) return { ok: false, error: 'Quantity must be a whole number from 1 to 9999.', skipped: false };
    if (stockQty == null) stockQty = locations.reduce(function (n, row) { return n + row.qty; }, 0);
    if (reason === 'received') {
      writeQty(locationId, readQty(locationId) + qty);
      return { ok: true, skipped: false, stockQty: stockQty + qty, locations: locations, error: '' };
    }
    if (reason !== 'sold' && reason !== 'damaged') return { ok: false, error: 'Unknown stock reason.', skipped: false };
    if (!locations.length) {
      if (stockQty < qty) return { ok: false, error: 'Not enough on hand.', skipped: false };
      return { ok: true, skipped: false, stockQty: stockQty - qty, locations: [], error: '' };
    }
    var have = readQty(locationId);
    var pool = stockQty - locations.reduce(function (n, row) { return n + row.qty; }, 0);
    if (have >= qty) {
      writeQty(locationId, have - qty);
      return { ok: true, skipped: false, stockQty: stockQty - qty, locations: locations, error: '' };
    }
    if (have === 0 && pool >= qty) {
      return { ok: true, skipped: false, stockQty: stockQty - qty, locations: locations, error: '' };
    }
    return { ok: false, error: 'That school does not have enough on hand.', skipped: false };
  }

  function applySaleToStock(source, locationId, lines) {
    var next = cloneItems(source);
    var i;
    for (i = 0; i < (lines || []).length; i += 1) {
      var line = lines[i];
      var item = next.filter(function (row) { return row.id === line.itemId; })[0];
      if (!item) return { ok: false, items: source, error: 'Unknown item.' };
      var applied = applyStockMove(item, { reason: 'sold', locationId: locationId, qty: line.qty || 1 });
      if (!applied.ok) return { ok: false, items: source, error: applied.error || 'Not enough on hand.' };
      if (!applied.skipped) {
        item.stockQty = applied.stockQty;
        item.locations = applied.locations;
      }
    }
    return { ok: true, items: next, error: '' };
  }

  function commitBooks(next) {
    if (liveItems) liveItems = next;
    else items = next;
  }

  function sellingSchool(ctx) {
    if (saleSchool) return saleSchool;
    var scope = ctx && ctx.schoolId ? ctx.schoolId() : 'waunakee';
    // Live, the school picks the stock and the bank account the money lands in. Never guess it.
    if (!scope || scope === 'all') return ctx && ctx.live ? '' : 'waunakee';
    return scope;
  }

  function clearSaleState() {
    saleKey = '';
    saleBusy = false;
    saleUnsure = '';
    miscAgreed = '';
  }

  var shopTax = null;

  function clearSaved() {
    saved = null;
    savedId = '';
  }

  function buyerRow(ctx) {
    if (buyer.kind !== 'member') return null;
    return people(ctx).filter(function (row) { return row.id === buyer.id; })[0] || null;
  }

  function today() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }

  function expiredMethod(method) {
    if (!method || method.methodType === 'bank' || !method.expMonth || !method.expYear) return false;
    return method.expYear + '-' + String(method.expMonth).padStart(2, '0') < today().slice(0, 7);
  }

  function chosenMethod() {
    return ((saved && saved.methods) || []).filter(function (row) { return row.id === savedId; })[0] || null;
  }

  /** Read the buyer's saved methods once per buyer and school. */
  function loadSaved(ctx, locationId) {
    var row = buyerRow(ctx);
    if (!ctx.live || !ctx.api || payMethod !== 'card' || !row || !isUuid(row.id) || !locationId) return;
    var key = row.id + '|' + locationId;
    if (saved && saved.key === key) return;
    saved = { key: key, state: 'loading', methods: [] };
    savedId = '';
    ctx.api('/v1/payment-methods?memberId=' + encodeURIComponent(row.id) + '&locationId=' + encodeURIComponent(locationId)).then(function (res) {
      if (!saved || saved.key !== key) return;
      var body = res && res.ok && res.body;
      if (!body || !Array.isArray(body.methods)) {
        saved.state = 'error';
      } else {
        saved.state = 'ready';
        saved.methods = body.methods;
        var marked = body.methods.filter(function (method) { return method.isDefault; });
        var pick = marked.length === 1 ? marked[0] : (body.methods.length === 1 ? body.methods[0] : null);
        savedId = pick && !expiredMethod(pick) ? pick.id : '';
      }
      if (ctx.render) ctx.render();
    });
  }

  /** The school's sales tax on shop items, read once per school. */
  function loadTax(ctx, locationId) {
    if (!ctx.live || !ctx.api || !locationId || (shopTax && shopTax.key === locationId)) return;
    shopTax = { key: locationId, state: 'loading', rateMilli: 0 };
    ctx.api('/v1/pos/categories?locationId=' + encodeURIComponent(locationId)).then(function (res) {
      if (!shopTax || shopTax.key !== locationId) return;
      var rate = res && res.ok && res.body ? Number(res.body.taxRateMilli) : NaN;
      shopTax.state = rate >= 0 ? 'ready' : 'error';
      shopTax.rateMilli = rate >= 0 ? rate : 0;
      if (ctx.render) ctx.render();
    });
  }

  function taxReady(locationId) {
    return !!shopTax && shopTax.key === locationId && shopTax.state === 'ready';
  }

  /** Same rounding as shopTaxCents in crm/src/tax.ts. */
  function taxOn(cents) {
    return shopTax && shopTax.state === 'ready' ? Math.round(cents * shopTax.rateMilli / 100000) : 0;
  }

  function taxLabel() {
    return 'Sales tax (' + Number((shopTax.rateMilli / 1000).toFixed(3)) + '%)';
  }

  function savedPicker(ctx) {
    var esc = ctx.esc;
    if (!ctx.live || payMethod !== 'card') return '';
    var row = buyerRow(ctx);
    var school = sellingSchool(ctx);
    if (!row) return '<p class="note">Choose the member whose card you are charging.</p>';
    if (!school) return '<p class="note">Choose the school making the sale to see saved cards.</p>';
    if (!saved || saved.state === 'loading') return '<p class="meta" role="status">Loading saved payment methods.</p>';
    if (saved.state === 'error') return '<p class="note">Saved payment methods did not load. <button type="button" class="textbtn" data-act="pos-saved-retry">Try again</button></p>';
    if (!saved.methods.length) {
      return '<p class="note">' + esc(row.first) + ' has no saved payment method at ' + esc(schoolName(school)) + '. Add one on their profile, or choose another way to pay.</p>';
    }
    return '<div class="pos-saved" role="radiogroup" aria-label="Charge to">' + saved.methods.map(function (method) {
      var gone = expiredMethod(method);
      var on = method.id === savedId;
      var exp = method.expMonth && method.expYear ? 'Expires ' + String(method.expMonth).padStart(2, '0') + '/' + String(method.expYear).slice(-2) : '';
      var detail = [gone ? 'Expired' : exp, method.isDefault ? 'Default' : ''].filter(Boolean).join(' · ');
      return '<button type="button" role="radio" class="pos-saved-row' + (on ? ' on' : '') + '" data-act="pos-saved" data-id="' + esc(method.id) + '" aria-checked="' + (on ? 'true' : 'false') + '"' + (gone ? ' disabled' : '') + '>' +
        '<strong>' + esc(method.label) + '</strong>' + (detail ? '<span class="meta">' + esc(detail) + '</span>' : '') + '</button>';
    }).join('') + '</div>' + (savedId ? '' : '<p class="note">Choose which one to charge.</p>');
  }

  function cartLines() {
    return cart.map(function (line) {
      var item = books().filter(function (row) { return row.id === line.itemId; })[0];
      return {
        itemId: line.itemId,
        name: item ? item.name : 'Item',
        sku: item ? item.sku : '',
        variant: line.variant || '',
        qty: line.qty,
        priceCents: item ? item.priceCents : 0,
        category: item ? item.category : 'Apparel',
      };
    }).filter(function (line) { return line.priceCents >= 0; });
  }

  /** Why a promo code cannot be used for this sale, or an empty string. The server checks again. */
  function promoProblem(promo, locationId) {
    var now = Date.now();
    if (promo.startsAt && Date.parse(promo.startsAt) > now) return 'That promo code has not started yet.';
    if (promo.endsAt && Date.parse(promo.endsAt) < now) return 'That promo code has ended.';
    var brand = promo.brand || 'shared';
    if (brand !== 'shared' && locationId && brand !== (String(locationId).indexOf('goninja') === 0 ? 'goninja' : 'lvlup')) {
      return 'That promo code is for ' + (brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + '.';
    }
    return '';
  }

  /** The promo that applies to this sale, or null. */
  function salePromo(ctx) {
    var promo = findPromo(promoCode);
    return promo && !promoProblem(promo, sellingSchool(ctx)) ? promo : null;
  }

  function currentQuote(ctx) {
    var lines = cartLines();
    return quoteCart(lines.map(function (line) { return { priceCents: line.priceCents, qty: line.qty }; }), salePromo(ctx));
  }

  function people(ctx) {
    var rows = ctx && ctx.people ? ctx.people() : [];
    return (rows || []).filter(function (row) { return row && row.first; });
  }

  function banner(ctx) {
    if (ctx && ctx.live) return '';
    return '<div class="note pos-banner" role="note">Practice register. Completing a sale does not charge a card. Stock at this school still updates.</div>';
  }

  function tabs(esc) {
    function tab(id, label) {
      var on = view === id;
      return '<button type="button" role="tab" class="' + (on ? 'on' : '') + '" data-act="pos-tab" data-tab="' + id + '" aria-selected="' + (on ? 'true' : 'false') + '">' + esc(label) + '</button>';
    }
    return '<div class="segment cols-4" role="tablist" aria-label="Pro Shop">' + tab('register', 'Register') + tab('fulfillment', 'Orders') + tab('inventory', 'Inventory') + tab('sales', 'Sales') + '</div>';
  }

  function stockBadge(status, esc) {
    if (status === 'out') return '<span class="badge out">Out</span>';
    if (status === 'low') return '<span class="badge low">Low</span>';
    if (status === 'in') return '<span class="badge in">In</span>';
    return '<span class="meta">' + esc('—') + '</span>';
  }

  function checkoutLabel(ctx, cents) {
    if (saleBusy) return 'Working…';
    if (!ctx.live || !cents) return 'Complete sale';
    if (payMethod === 'card') return chosenMethod() ? 'Charge ' + ctx.money(cents) + ' to ' + chosenMethod().label : 'Complete sale';
    if (payMethod === 'cash' || payMethod === 'check') return 'Record ' + ctx.money(cents) + ' ' + payMethod;
    return 'Complete sale';
  }

  function registerPage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var schoolId = sellingSchool(ctx);
    loadSaved(ctx, schoolId);
    loadTax(ctx, schoolId);
    var q = productQuery.trim().toLowerCase();
    var gridItems = books().filter(function (item) {
      if (!q) return true;
      var blob = (item.name + ' ' + item.sku + ' ' + item.category + ' ' + variantSummary(item)).toLowerCase();
      return blob.indexOf(q) >= 0;
    });
    var grid = gridItems.length ? gridItems.map(function (item) {
      var picked = picks[item.id] || variantLabel((item.variants || [])[0]) || '';
      var options = (item.variants || []).map(function (variant) {
        var label = variantLabel(variant);
        return '<option value="' + esc(label) + '"' + (label === picked ? ' selected' : '') + '>' + esc(label) + '</option>';
      }).join('');
      var here = locQty(item, schoolId);
      var hereText = !schoolId ? '' : item.stockQty == null && !(item.locations || []).length
        ? 'Not tracked'
        : (here == null ? 'Not split' : (here + ' at this school'));
      var variantField = options
        ? '<label>Size<select data-act="pos-variant" data-id="' + esc(item.id) + '">' + options + '</select></label>'
        : '';
      return '<article class="card pos-product">' + thumbHtml(item, esc) + '<strong>' + esc(item.name) + '</strong>' +
        '<div class="meta">' + esc(item.category) + ' · ' + esc(money(item.priceCents)) + '</div>' +
        '<div class="meta">' + esc(hereText) + '</div>' + variantField +
        '<button type="button" class="big primary" data-act="pos-add" data-id="' + esc(item.id) + '">Add</button></article>';
    }).join('') : (liveDeskNow() && !books().length
      ? '<p class="empty-state"><strong>' + esc(liveShopState === 'loading' ? 'Loading the GymDesk Pro Shop…' : liveShopState === 'error' ? 'The Pro Shop catalog is not loaded.' : 'No GymDesk Pro Shop items in this view.') + '</strong></p>'
      : '<p class="empty-state"><strong>No item matches that.</strong> Try a shorter name, or use Other charge.</p>');

    var lines = cartLines();
    var quote = currentQuote(ctx);
    var tax = ctx.live && payMethod !== 'preview' ? taxOn(quote.totalCents) : 0;
    var lineHtml = lines.length ? lines.map(function (line, index) {
      return '<div class="pos-line"><div><strong>' + esc(line.name) + '</strong><div class="meta">' +
        esc(line.variant || line.sku) + ' · ×' + line.qty + '</div></div>' +
        '<div>' + esc(money(line.priceCents * line.qty)) + '</div>' +
        '<button type="button" class="textbtn" data-act="pos-remove" data-index="' + index + '">Remove</button></div>';
    }).join('') : '<p class="empty-state"><strong>Cart is empty.</strong> Tap Add on an item.</p>';
    var discountLine = quote.discountCents
      ? '<div class="split"><span>Promo</span><strong>−' + esc(money(quote.discountCents)) + '</strong></div>'
      : findPromo(promoCode) && !salePromo(ctx) ? '<p class="note">' + esc(promoProblem(findPromo(promoCode), sellingSchool(ctx))) + '</p>' : '';

    var query = memberQuery.trim().toLowerCase();
    var matches = people(ctx).filter(function (row) {
      if (!query) return false;
      return ((row.first || '') + ' ' + (row.last || '')).toLowerCase().indexOf(query) >= 0;
    }).slice(0, 6);
    var matchHtml = matches.map(function (row) {
      return '<button type="button" class="chip" data-act="pos-member" data-id="' + esc(row.id) + '">' +
        esc(row.first + ' ' + row.last) + '</button>';
    }).join('');
    var who = buyer.kind === 'guest'
      ? 'Guest'
      : (function () {
        var row = people(ctx).filter(function (p) { return p.id === buyer.id; })[0];
        return row ? (row.first + ' ' + row.last) : 'Member';
      })();

    var schoolChips = SCHOOLS.map(function (row) {
      var on = row[0] === schoolId;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-school" data-id="' + esc(row[0]) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(row[1]) + '</button>';
    }).join('');
    function pay(id, label) {
      var on = payMethod === id;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-pay" data-id="' + id + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(label) + '</button>';
    }

    var receiptHtml = receipt ? renderReceipt(ctx, receipt) : '';

    return '<section class="pos-register" aria-label="Register">' +
      '<div class="pos-layout"><div><label>Search products<input id="pos-q" value="' + esc(productQuery) + '" placeholder="Tee, belt, or size" autocomplete="off"></label>' +
      '<div class="pos-grid">' + grid + '</div></div>' +
      '<div class="card pos-cart"><h2>Cart</h2>' +
      '<p class="meta">Selling at</p><div class="chips">' + schoolChips + '</div>' +
      lineHtml +
      '<label>Promo code<input id="pos-promo" value="' + esc(promoCode) + '" placeholder="' + (ctx.live ? 'Optional' : 'TEAM10') + '" autocomplete="off"></label>' +
      discountLine +
      (tax ? '<div class="split"><span>' + esc(taxLabel()) + '</span><strong>' + esc(money(tax)) + '</strong></div>' : '') +
      '<div class="pos-total"><span>Total</span><strong>' + esc(money(quote.totalCents + tax)) + '</strong></div>' +
      '<label>Member or guest<input id="pos-member-q" value="' + esc(memberQuery) + '" placeholder="' + (ctx.live ? 'Member name' : 'Sample name') + '" autocomplete="off"></label>' +
      '<div class="chips">' + matchHtml +
      '<button type="button" class="chip' + (buyer.kind === 'guest' ? ' on' : '') + '" data-act="pos-guest">Guest</button></div>' +
      '<p class="meta">Sale for ' + esc(who) + '</p>' +
      '<div class="chips" role="group" aria-label="Payment">' + pay('cash', 'Cash') + pay('check', 'Check') + pay('card', 'Card on file') + pay('preview', 'No charge') + '</div>' +
      savedPicker(ctx) +
      '<button type="button" class="big primary" data-act="pos-checkout"' + (lines.length && !saleBusy ? '' : ' disabled') + '>' + esc(checkoutLabel(ctx, quote.totalCents + tax)) + '</button>' +
      '<button type="button" class="big" data-act="pos-misc">' + (miscOpen ? 'Hide other charge' : 'Other charge') + '</button>' +
      miscForm(ctx) +
      (saleNote ? '<p class="' + (saleUnsure ? 'note' : 'meta') + '" role="status">' + esc(saleNote) + '</p>' : '') +
      (saleUnsure ? '<button type="button" class="big" data-act="pos-new-sale">Start a new sale</button>' : '') +
      '<p class="meta">' + (ctx.live
        ? 'Card on file charges right away. Cash and checks are recorded as income. No charge only updates stock.'
        : 'Cash and No charge do not charge a card. Card on file is off in this practice register.') + '</p>' +
      '</div></div>' + receiptHtml + '</section>';
  }

  function renderReceipt(ctx, row) {
    var esc = ctx.esc;
    var money = ctx.money;
    var lines = (row.lines || []).map(function (line) {
      return '<li>' + esc(line.name + (line.variant ? ' · ' + line.variant : '') + ' × ' + line.qty) + ' · ' + esc(money(line.priceCents * line.qty)) + '</li>';
    }).join('');
    return '<article class="card pos-receipt" aria-label="Receipt"><h2>Receipt ' + esc(row.id) + '</h2>' +
      '<p>' + esc(row.buyer) + ' · ' + esc(schoolName(row.locationId)) + ' · ' + esc(row.methodLabel) + '</p>' +
      '<ul class="shop-lines">' + lines + '</ul>' +
      (row.discountCents ? '<p>Promo ' + esc(row.promo || '') + ' −' + esc(money(row.discountCents)) + '</p>' : '') +
      (row.taxCents ? '<p>Sales tax ' + esc(money(row.taxCents)) + '</p>' : '') +
      '<p><strong>' + esc(money(row.totalCents)) + '</strong></p>' +
      '<p class="meta">' + esc(row.note) + '</p></article>';
  }

  function inventoryPage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var q = invQuery.trim().toLowerCase();
    var rows = books().filter(function (item) {
      if (invFilter === 'low' || invFilter === 'attention') {
        if (!itemNeedsAttention(item)) return false;
      }
      if (invFilter === 'out') {
        var out = (item.locations || []).some(function (row) { return row.qty <= 0; }) || item.stockQty === 0;
        if (!out) return false;
      }
      if (!q) return true;
      var blob = (item.name + ' ' + item.sku + ' ' + (item.category || '') + ' ' + variantSummary(item)).toLowerCase();
      return blob.indexOf(q) >= 0;
    });
    var filters = [['all', 'All'], ['low', 'Low'], ['out', 'Out']].map(function (pair) {
      var on = invFilter === pair[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-inv-filter" data-id="' + pair[0] + '">' + esc(pair[1]) + '</button>';
    }).join('');
    var head = '<div class="pos-inv-row pos-inv-head"><span>Item</span>' + SCHOOLS.map(function (s) {
      return '<span>' + esc(s[1]) + '</span>';
    }).join('') + '<span></span></div>';
    var body = rows.length ? rows.map(function (item) {
      var cost = item.costCents == null ? 'Cost n/a' : ('Cost ' + money(item.costCents));
      var cells = SCHOOLS.map(function (s) {
        var qty = locQty(item, s[0]);
        var status = locationStatus(qty, item.lowStockAt);
        var text = qty == null ? '—' : String(qty);
        return '<span class="pos-qty">' + esc(text) + stockBadge(status, esc) + '</span>';
      }).join('');
      var pool = unassigned(item);
      var extra = pool ? '<div class="meta">Not split: ' + pool + '</div>' : '';
      return '<div class="pos-inv-row"><span class="pos-inv-item">' + thumbHtml(item, esc) + '<span><strong>' + esc(item.name) + '</strong><div class="meta">' +
        esc(item.sku) + ' · ' + esc(item.category) + ' · ' + esc(money(item.priceCents)) + ' · ' + esc(cost) +
        (variantSummary(item) ? ' · ' + esc(variantSummary(item)) : '') + '</div>' + extra + '</span></span>' +
        cells +
        '<span class="pos-inv-actions"><button type="button" class="textbtn" data-act="pos-edit" data-id="' + esc(item.id) + '">Edit</button>' +
        '<button type="button" class="textbtn" data-act="pos-adjust" data-id="' + esc(item.id) + '">Adjust stock</button></span></div>';
    }).join('') : '<p class="quiet">No items in this filter.</p>';
    return '<section class="pos-inventory" aria-label="Inventory">' +
      '<div class="split"><label>Search inventory<input id="pos-inv-q" value="' + esc(invQuery) + '" placeholder="Name, SKU, size, or rank" autocomplete="off"></label>' +
      '<button type="button" class="big primary" data-act="pos-new">Add item</button></div>' +
      '<div class="chips">' + filters + '</div>' +
      '<p class="meta">Every Pro Shop item, with a count at each school. Low and out use the item&rsquo;s low-stock line.</p>' +
      itemFormHtml(ctx) + adjustFormHtml(ctx) +
      '<div class="pos-inv">' + head + body + '</div></section>';
  }

  function itemFormHtml(ctx) {
    if (!itemForm) return '';
    var esc = ctx.esc;
    var f = itemForm;
    function brand(v, label) {
      return '<option value="' + v + '"' + (f.brand === v ? ' selected' : '') + '>' + esc(label) + '</option>';
    }
    var categories = categoryChoices(f.category);
    var photo = String(f.photoUrl || '').trim();
    var photoOk = /^https?:\/\//i.test(photo);
    var extraVariants = (f.variants || []).slice(1).map(variantLabel).filter(Boolean);
    var categoryOptions = (f.id ? '<option value="' + KEEP_CATEGORY + '">Keep current category</option>' : '') +
      categories.map(function (c) {
        return '<option value="' + esc(c) + '"' + (f.category === c ? ' selected' : '') + '>' + esc(c) + '</option>';
      }).join('');
    return '<form class="card inv-form"><h3>' + (f.id ? 'Edit item' : 'New item') + '</h3>' +
      '<label>Name<input id="pos-item-name" value="' + esc(f.name || '') + '" autocomplete="off"></label>' +
      (f.id ? '' : '<label>SKU<input id="pos-item-sku" value="' + esc(f.sku || '') + '" placeholder="Leave blank to make one from the name" autocomplete="off"></label>') +
      '<label>Description<input id="pos-item-description" value="' + esc(f.description || '') + '" placeholder="Short description" autocomplete="off"></label>' +
      '<div class="inv-grid"><label>Brand<select id="pos-item-brand">' + brand('lvlup', 'LVLUP') + brand('goninja', 'Go Ninja') + brand('shared', 'Shared') + '</select></label>' +
      '<label>Category<select id="pos-item-category">' + categoryOptions + '</select></label></div>' +
      '<label>Photo URL<input id="pos-item-photo" value="' + esc(photo) + '" placeholder="https://" autocomplete="off"></label>' +
      '<div class="pos-photo-preview" id="pos-item-photo-preview">' +
      (photoOk ? '<img class="pos-thumb" alt="" src="' + esc(photo) + '" onerror="this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'pos-thumb pos-thumb-fallback\'}))">' : '<span class="pos-thumb pos-thumb-fallback" aria-hidden="true"></span>') +
      '<span class="meta">Optional photo. Leave blank to keep the current picture on edit.</span></div>' +
      '<div class="inv-grid"><label>Price, dollars<input id="pos-item-price" inputmode="decimal" value="' + esc(f.priceDollars || '') + '" placeholder="22.00"></label>' +
      '<label>Cost, dollars<input id="pos-item-cost" inputmode="decimal" value="' + esc(f.costDollars || '') + '" placeholder="Blank if unknown"></label>' +
      '<label>Low at<input id="pos-item-low" inputmode="numeric" value="' + esc(f.lowStockAt == null ? '5' : f.lowStockAt) + '"></label></div>' +
      '<div class="inv-grid"><label>Size<input id="pos-item-size" value="' + esc(f.size || '') + '" placeholder="YM" autocomplete="off"></label>' +
      '<label>Color<input id="pos-item-color" value="' + esc(f.color || '') + '" placeholder="#1e3a8a" autocomplete="off"></label>' +
      '<label>Belt rank<input id="pos-item-rank" value="' + esc(f.rank || '') + '" placeholder="Yellow" autocomplete="off"></label></div>' +
      (extraVariants.length ? '<p class="meta">Other sizes stay on this item: ' + esc(extraVariants.join(', ')) + '</p>' : '') +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-item-save">' + (f.id ? 'Save item' : 'Add item') + '</button>' +
      '<button type="button" class="big" data-act="pos-item-cancel">Cancel</button></div>' +
      '<p class="meta">Preview saves stay on this device. Live mode posts /v1/shop/inventory. Nothing is charged.</p></form>';
  }

  function adjustFormHtml(ctx) {
    if (!adjustForm) return '';
    var esc = ctx.esc;
    var item = books().filter(function (row) { return row.id === adjustForm.itemId; })[0];
    if (!item) return '';
    var schools = SCHOOLS.map(function (row) {
      return '<option value="' + esc(row[0]) + '">' + esc(row[1]) + '</option>';
    }).join('');
    var reasons = REASONS.map(function (row) {
      return '<option value="' + row[0] + '">' + esc(row[1]) + '</option>';
    }).join('');
    return '<form class="card inv-form"><h3>Adjust ' + esc(item.name) + '</h3>' +
      '<div class="inv-grid"><label>School<select id="pos-adj-school">' + schools + '</select></label>' +
      '<label>Reason<select id="pos-adj-reason">' + reasons + '</select></label>' +
      '<label>Quantity<input id="pos-adj-qty" inputmode="numeric" value="1"></label></div>' +
      '<label>Transfer to<select id="pos-adj-to"><option value="">Same school</option>' + schools + '</select></label>' +
      '<label>Note<input id="pos-adj-note" placeholder="Received shipment" autocomplete="off"></label>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-adj-save">Save stock change</button>' +
      '<button type="button" class="big" data-act="pos-adj-cancel">Cancel</button></div>' +
      '<p class="meta">Received, sold, damaged, and adjust change the count. Transfer moves pieces between schools and keeps the company total. Nothing is charged.</p></form>';
  }

  function queueShort(ctx, locationId, short) {
    if (!short || !short.length) return;
    var who = buyerLabel(ctx);
    short.forEach(function (line) {
      deskLines.unshift({
        id: 'desk-' + line.itemId + '-' + deskLines.length,
        buyerName: who,
        itemName: line.name,
        variant: line.variant || '',
        locationId: locationId,
        soldOn: '2026-12-12',
        status: 'needs_ordering',
        note: 'Sold with none left at this school.',
        kind: line.kind || 'sold_short',
        qty: line.qty,
        itemId: line.itemId,
        actor: 'Front desk',
        statusAt: '2026-12-12',
      });
    });
  }

  function receiveStock(adds) {
    if (!adds || !adds.length) return;
    var next = cloneItems(books());
    adds.forEach(function (add) {
      var item = next.filter(function (row) { return row.id === add.itemId; })[0];
      if (!item) return;
      var applied = applyStockMove(item, { reason: 'received', locationId: add.locationId, qty: add.qty });
      if (applied.ok && !applied.skipped) {
        item.stockQty = applied.stockQty;
        item.locations = applied.locations;
      }
    });
    commitBooks(next);
  }

  function setDeskStatus(ids, status) {
    var updated = applyDeskStatuses(deskLines, ids, status, 'Front desk', '2026-12-12');
    deskLines = updated.lines;
    receiveStock(updated.received);
    deskSelected = {};
    return updated;
  }

  /** What is in the form right now, so a redraw does not wipe it. */
  function typedMisc() {
    if (typeof document === 'undefined' || !document.getElementById('pos-misc-desc')) return {};
    return { desc: readValue('pos-misc-desc'), amount: readValue('pos-misc-amt'), cat: readValue('pos-misc-cat'), note: readValue('pos-misc-note'), taxable: isChecked('pos-misc-tax') };
  }

  function miscForm(ctx) {
    if (!miscOpen) return '';
    var esc = ctx.esc;
    var draft = Object.assign({}, miscDraft, typedMisc());
    var school = draft.locationId || sellingSchool(ctx);
    var schools = SCHOOLS.map(function (row) {
      var on = row[0] === school;
      return '<option value="' + esc(row[0]) + '"' + (on ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('');
    var cats = MISC_CATS.map(function (row) {
      return '<option value="' + esc(row[0]) + '"' + (row[0] === (draft.cat || '') ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('');
    return '<form class="card inv-form" aria-label="Other charge"><h3>Other charge</h3>' +
      '<label>Description<input id="pos-misc-desc" value="' + esc(draft.desc || '') + '" placeholder="Replacement card" autocomplete="off"></label>' +
      '<div class="inv-grid"><label>Amount, dollars<input id="pos-misc-amt" value="' + esc(draft.amount || '') + '" inputmode="decimal" placeholder="15.00"></label>' +
      (ctx.live ? '' : '<label>School<select id="pos-misc-school">' + schools + '</select></label>') +
      '<label>Category<select id="pos-misc-cat">' + cats + '</select></label></div>' +
      '<label>Note<input id="pos-misc-note" value="' + esc(draft.note || '') + '" placeholder="Optional" autocomplete="off"></label>' +
      (ctx.live ? '<label class="check"><input type="checkbox" id="pos-misc-tax"' + (draft.taxable ? ' checked' : '') + '> Add sales tax' + (taxReady(school) ? ' (' + Number((shopTax.rateMilli / 1000).toFixed(3)) + '%)' : '') + '. Use this for merchandise.</label>' : '') +
      '<p class="meta">Sale for ' + esc(buyerLabel(ctx)) + '. Uses the same payment choice as the cart. ' + (ctx.live ? '' : 'This does not charge a card.') + '</p>' +
      '<button type="button" class="big primary" data-act="pos-misc-save"' + (saleBusy ? ' disabled' : '') + '>' + esc(saleBusy ? 'Working…' : draft.total && chosenMethod() && payMethod === 'card' ? 'Charge ' + ctx.money(draft.total) + ' to ' + chosenMethod().label : ctx.live && payMethod === 'card' ? 'Review charge' : 'Save charge') + '</button></form>';
  }

  function fulfillmentPage(ctx) {
    var esc = ctx.esc;
    var schoolRows = deskLines.filter(function (line) {
      return deskSchool === 'all' || line.locationId === deskSchool;
    });
    var counts = deskCounts(schoolRows);
    var visible = schoolRows.filter(function (line) {
      if (deskFilter === 'open') return deskOpen(line.status);
      if (deskFilter === 'all') return true;
      return line.status === deskFilter;
    });
    var countPills = DESK_STATUSES.map(function (pair) {
      return '<div class="kpi"><span>' + esc(pair[1]) + '</span><strong>' + (counts[pair[0]] || 0) + '</strong></div>';
    }).join('');
    var schoolChips = '<button type="button" class="chip' + (deskSchool === 'all' ? ' on' : '') + '" data-act="pos-desk-school" data-id="all">All schools</button>' +
      SCHOOLS.map(function (row) {
        var on = deskSchool === row[0];
        return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-desk-school" data-id="' + esc(row[0]) + '">' + esc(row[1]) + '</button>';
      }).join('');
    var statusChips = '<button type="button" class="chip' + (deskFilter === 'open' ? ' on' : '') + '" data-act="pos-desk-filter" data-id="open">Open</button>' +
      '<button type="button" class="chip' + (deskFilter === 'all' ? ' on' : '') + '" data-act="pos-desk-filter" data-id="all">All</button>' +
      DESK_STATUSES.map(function (pair) {
        var on = deskFilter === pair[0];
        return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-desk-filter" data-id="' + pair[0] + '">' + esc(pair[1]) + '</button>';
      }).join('');
    var bulk = '<div class="split"><label>Mark selected<select id="pos-desk-bulk">' + DESK_STATUSES.map(function (pair) {
      return '<option value="' + pair[0] + '">' + esc(pair[1]) + '</option>';
    }).join('') + '</select></label><button type="button" class="big" data-act="pos-desk-bulk">Apply to selected</button></div>';
    var rows = visible.length ? visible.map(function (line) {
      var checked = deskSelected[line.id] ? ' checked' : '';
      var options = DESK_STATUSES.map(function (pair) {
        return '<option value="' + pair[0] + '"' + (line.status === pair[0] ? ' selected' : '') + '>' + esc(pair[1]) + '</option>';
      }).join('');
      return '<div class="pos-desk-row"><label><input type="checkbox" data-act="pos-desk-check" data-id="' + esc(line.id) + '"' + checked + '></label>' +
        '<span><strong>' + esc(line.buyerName) + '</strong><div class="meta">' + esc(line.itemName) + (line.variant ? ' · ' + esc(line.variant) : '') + ' × ' + line.qty + '</div></span>' +
        '<span>' + esc(schoolName(line.locationId)) + '</span>' +
        '<span>' + esc(line.soldOn) + '</span>' +
        '<span><select data-act="pos-desk-one" data-id="' + esc(line.id) + '"' + (deskOpen(line.status) ? '' : ' disabled') + '>' + options + '</select>' +
        '<div class="meta">' + esc(line.actor || 'Front desk') + ' · ' + esc(line.statusAt) + '</div></span>' +
        '<span class="meta">' + esc(line.note || '') + '</span></div>';
    }).join('') : '<p class="empty-state"><strong>Nothing to order or hand over.</strong> Try another school or status.</p>';
    return '<section class="pos-fulfillment" aria-label="Orders">' +
      '<p class="lede">Items still to order, receive, or hand to a family. A name only.</p>' +
      '<div class="kpis shop-counts">' + countPills + '</div>' +
      '<div class="chips">' + schoolChips + '</div>' +
      '<div class="chips">' + statusChips + '</div>' +
      bulk +
      '<div class="pos-desk"><div class="pos-desk-row pos-desk-head"><span></span><span>Member or guest</span><span>School</span><span>Sold</span><span>Status</span><span>Note</span></div>' +
      rows + '</div></section>';
  }

  function salesPage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var scope = ctx && ctx.schoolId ? ctx.schoolId() : 'all';
    var rows = (liveSales || []).filter(function (row) {
      return !scope || scope === 'all' || row.locationId === scope;
    });
    if (liveSales == null) return '<section class="card"><h2>Sales history</h2><p class="meta">Sales history loads with the live catalog.</p></section>';
    if (!rows.length) return '<section class="card"><h2>Sales history</h2><p class="meta">No imported Pro Shop sales for this school yet.</p></section>';
    return '<section class="card" aria-label="Sales history"><h2>Sales history</h2>' +
      '<p class="meta">' + liveSalesTotal + ' imported sale' + (liveSalesTotal === 1 ? '' : 's') + '.</p>' +
      rows.map(function (row) {
        var school = ctx.school ? ctx.school(row.locationId).name : row.locationId;
        return '<div class="split"><span><strong>' + esc(row.itemName) + '</strong><div class="meta">' + esc((row.soldOn || '') + ' · ' + school + (row.sku ? ' · ' + row.sku : '') + ' · qty ' + row.qty) + '</div></span><strong>' + esc(money(row.amountCents || 0)) + '</strong></div>';
      }).join('') + '</section>';
  }

  function page(ctx) {
    var esc = ctx.esc;
    pull(ctx);
    return '<div class="pos-page" data-pos="' + esc(view) + '"><h1>Pro Shop</h1>' +
      '<p class="lede">Sell an item, charge something else, mark a pickup, or review sales history.</p>' +
      banner(ctx) + loadErrorHtml(esc) + tabs(esc) +
      (view === 'inventory' ? inventoryPage(ctx) : view === 'fulfillment' ? fulfillmentPage(ctx) : view === 'sales' ? salesPage(ctx) : registerPage(ctx)) +
      '</div>';
  }

  function loadErrorHtml(esc) {
    if (!liveDeskNow() || liveShopState !== 'error') return '';
    return '<div class="note desk-load-error" role="alert"><p>' + esc(liveShopError) + '</p>' +
      '<button type="button" class="big" data-act="pos-retry">Retry</button></div>';
  }

  // Lets the next page() load again: Retry, or a new sign-in through pullLive().
  function clearLoadError() {
    if (liveShopState !== 'error') return;
    liveKey = '';
    liveShopState = liveDeskNow() ? 'idle' : '';
    liveShopError = '';
  }

  // Runs from render. A refused call can also refresh the sign-in token, which
  // changes the key, so loading and error both have to stop here on their own.
  function pull(ctx) {
    if (ctx && ctx.live && ctx.api && (liveShopState === 'loading' || liveShopState === 'error')) return;
    var tokenBit = ctx && typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    var key = (ctx && ctx.live ? 'live:' : 'demo:') + tokenBit;
    if (liveKey === key && (!liveDeskNow() || liveShopState === 'ready')) return;
    liveKey = key;
    if ((ctx && ctx.live ? 'live' : 'demo') !== 'live' || !ctx.api) {
      liveItems = liveDeskNow() ? [] : null;
      liveSales = liveDeskNow() ? [] : null;
      promos = liveDeskNow() ? [] : [SAMPLE_PROMO];
      if (liveDeskNow()) items = [];
      liveShopState = liveDeskNow() ? 'idle' : '';
      return;
    }
    liveShopState = 'loading';
    liveShopError = '';
    var scope = ctx && ctx.schoolId ? ctx.schoolId() : 'all';
    var salesQ = scope && scope !== 'all' ? ('?locationId=' + encodeURIComponent(scope) + '&limit=80') : '?limit=80';
    ctx.api('/v1/pro-shop/sales' + salesQ).then(function (res) {
      liveSales = (res && res.ok && res.body && Array.isArray(res.body.sales)) ? res.body.sales : [];
      liveSalesTotal = (res && res.ok && res.body && res.body.total != null) ? Number(res.body.total) || 0 : liveSales.length;
      if (ctx.render) ctx.render();
    });
    ctx.api('/v1/shop/inventory').then(function (res) {
      if (res && res.ok && res.body && Array.isArray(res.body.items)) {
        liveItems = res.body.items.map(normalizeLive);
        liveShopState = 'ready';
        liveShopError = '';
        if (ctx.render) ctx.render();
        return;
      }
      liveItems = [];
      liveShopState = 'error';
      liveShopError = (res && res.offline)
        ? 'The live CRM API is offline. The Pro Shop catalog could not be loaded.'
        : 'The GymDesk Pro Shop catalog could not be loaded.';
      if (ctx.render) ctx.render();
    });
    ctx.api('/v1/shop/promos').then(function (res) {
      var rows = res && res.ok && res.body && Array.isArray(res.body.promos) ? res.body.promos : [];
      var active = rows.filter(function (row) { return row && row.active !== false && row.code; }).map(function (row) {
        return { code: row.code, kind: row.kind, percent: row.percent, amountCents: row.amountCents, brand: row.brand, startsAt: row.startsAt, endsAt: row.endsAt };
      });
      promos = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true)
        ? active
        : (active.length ? active.concat([SAMPLE_PROMO]) : [SAMPLE_PROMO]);
    });
  }

  function normalizeLive(row) {
    row = row || {};
    return {
      id: row.id,
      sku: row.sku,
      name: row.name,
      brand: row.brand,
      category: row.category,
      description: row.description || row.name,
      priceCents: row.priceCents,
      costCents: row.costCents == null ? null : row.costCents,
      lowStockAt: row.lowStockAt == null ? 5 : row.lowStockAt,
      variants: row.variants || [],
      stockQty: row.stockQty == null ? null : row.stockQty,
      locations: Array.isArray(row.locations) ? row.locations : [],
      photoUrl: row.photoUrl || row.photo_url || '',
      gymdeskProductId: row.gymdeskProductId || row.gymdesk_product_id || '',
      fulfillmentModes: Array.isArray(row.fulfillmentModes) ? row.fulfillmentModes : ['studio_pickup'],
    };
  }

  function readValue(id) {
    var node = typeof document !== 'undefined' ? document.getElementById(id) : null;
    return node ? node.value : '';
  }

  function isChecked(id) {
    var node = typeof document !== 'undefined' ? document.getElementById(id) : null;
    return !!(node && node.checked);
  }

  function dollarsToCents(text) {
    var cleaned = String(text == null ? '' : text).trim();
    if (!cleaned) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
    var parts = cleaned.split('.');
    return Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0').slice(0, 2));
  }

  function toast(ctx, tone, text) {
    if (ctx && ctx.toast) ctx.toast(tone, text);
    else if (ctx && ctx.render) ctx.render();
  }

  function isUuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
  }

  var METHOD_LABELS = { card: 'Card on file', cash: 'Cash', check: 'Check', preview: 'No charge' };

  /** `paid` is what takePayment returned. A preview sale passes null. */
  function finishSale(ctx, lines, quote, locationId, paid, note) {
    receipt = {
      id: paid && paid.reference ? paid.reference : (ctx && ctx.live ? 'No charge' : 'POS-SAMPLE-' + String(Date.now()).slice(-4)),
      buyer: buyerLabel(ctx),
      locationId: locationId,
      methodLabel: (paid && paid.methodLabel) || METHOD_LABELS[payMethod] || 'Cash',
      lines: lines,
      discountCents: quote.discountCents,
      taxCents: (paid && paid.taxCents) || 0,
      promo: quote.discountCents ? String(promoCode).trim().toUpperCase() : '',
      totalCents: quote.totalCents + ((paid && paid.taxCents) || 0),
      charged: !!(paid && paid.charged),
      note: note,
    };
    saleNote = note;
    clearSaleState();
    toast(ctx, paid && (paid.stockFailed || paid.amountUnsure) ? 'bad' : 'ok', note);
  }

  /** The items at their shop price. The server takes off the promo and adds the tax. */
  function paymentLines(lines, category) {
    return lines.map(function (line) {
      return { category: category, description: line.name + (line.variant ? ' · ' + line.variant : ''), amountCents: line.priceCents, qty: line.qty, refId: line.sku || '' };
    }).filter(function (line) { return line.amountCents > 0; });
  }

  /** The same sale details for a card charge and for cash or a check. */
  function saleBody(input, body) {
    body.expectedTotalCents = input.quote.totalCents + input.taxCents;
    body.lineItems = input.lines.map(function (line) { return Object.assign({ kind: input.kind, taxable: input.taxCents > 0 }, line); });
    if (input.quote.discountCents) body.promoCode = String(promoCode).trim().toUpperCase();
    return body;
  }

  function stopSale(ctx, message, unsure) {
    saleBusy = false;
    saleUnsure = unsure || '';
    saleNote = message;
    toast(ctx, 'bad', message);
    return null;
  }

  /**
   * Take the money for a live sale. Resolves to { charged, methodLabel, taxCents, reference },
   * or null when nothing was taken or the answer was unclear. Stock moves only after this.
   */
  function takePayment(ctx, input) {
    if (payMethod === 'preview' || input.quote.totalCents === 0) {
      return Promise.resolve({ charged: false, methodLabel: 'No charge', taxCents: 0, reference: '' });
    }
    var member = buyerRow(ctx);
    if (payMethod === 'card') return chargeSaved(ctx, input, member);
    return recordCash(ctx, input, member);
  }

  function errorText(res, fallback) {
    return (res && res.body && res.body.error && res.body.error.message) || fallback;
  }

  function chargeSaved(ctx, input, member) {
    var method = chosenMethod();
    if (!saleKey) saleKey = 'pos-' + root.crypto.randomUUID();
    return ctx.api('/v1/pos/charge', { method: 'POST', body: saleBody(input, {
      memberId: member.id,
      locationId: input.locationId,
      paymentMethodId: method.id,
      idempotencyKey: saleKey,
    }) }).then(function (res) {
      var body = (res && res.body) || {};
      if (res && res.ok && body.charged) {
        return { charged: true, methodLabel: body.methodLabel || method.label, taxCents: body.taxCents == null ? input.taxCents : body.taxCents, reference: body.invoiceNumber || '', receiptEmail: body.receiptEmail };
      }
      // The sale number is kept, so trying again cannot charge a second time.
      if (!res || res.offline || body.unconfirmed || res.status >= 500) {
        return stopSale(ctx, errorText(res, 'The connection dropped, so this card may or may not have been charged. Tap the charge button again to check. It will not charge twice.'), 'charge');
      }
      var code = body.error && body.error.code;
      // The buyer or school changed after a first try that may have been charged. Keep the number, so only a new sale can go on.
      if (code === 'key_in_use') return stopSale(ctx, 'This sale changed after the first try, and that try may have been charged. Nothing was charged this time. Check the first one before you start a new sale.', 'charge');
      if (code === 'earlier_sale_charged') {
        // These items are partly paid for. Leaving them up would charge the family for them again.
        cart = [];
        miscDraft = null;
        miscOpen = false;
        clearSaleState();
        return stopSale(ctx, errorText(res, '') + ' Ring up only what was not in the first try. Stock did not change for the first try, so correct any shop items in Inventory.', 'charged');
      }
      saleKey = '';
      if (res.demo) return stopSale(ctx, 'Sign in to charge a card. Nothing was charged.');
      if (res.ok) return stopSale(ctx, 'Card charges are turned off. Nothing was charged.');
      return stopSale(ctx, errorText(res, 'The card was not charged.'));
    });
  }

  function recordCash(ctx, input, member) {
    var retry = saleUnsure === 'cash';
    var names = input.lines.map(function (line) { return line.description + (line.qty > 1 ? ' × ' + line.qty : ''); }).join(', ');
    var payload = saleBody(input, {
      method: payMethod,
      locationId: input.locationId,
      register: true,
      note: ((input.note ? input.note + ' · ' : '') + names).slice(0, 300),
      // The items are in front of staff, so the same price earlier this week is not a duplicate.
      // After a dropped connection it might be this very sale, so the server checks.
      confirmDuplicate: !retry,
    });
    if (member && isUuid(member.id)) payload.memberId = member.id;
    return ctx.api('/v1/pos/manual-payment', { method: 'POST', body: payload }).then(function (res) {
      var body = (res && res.body) || {};
      if (res && res.ok && body.persisted) {
        // It is saved either way. Say the amount is right only when the server confirmed it.
        var matched = Number.isInteger(body.taxCents) && body.totalCents === payload.expectedTotalCents;
        return { charged: false, amountUnsure: !matched, methodLabel: METHOD_LABELS[payMethod], taxCents: matched ? body.taxCents : input.taxCents, reference: String(body.paymentRef || '').slice(0, 8).toUpperCase(), receiptEmail: body.receiptEmail };
      }
      if (res && res.status === 409 && body.error && body.error.code === 'possible_duplicate') {
        return stopSale(ctx, 'A matching payment is already recorded, so this one was not recorded again. If that was this sale, start a new sale.', 'cash');
      }
      if (!res || res.offline || res.status >= 500) {
        return stopSale(ctx, 'The connection dropped, so this payment may or may not be recorded. Try again. A match will not be recorded twice.', 'cash');
      }
      if (res.demo) return stopSale(ctx, 'Sign in to record a payment. Nothing was recorded.');
      if (res.ok) return stopSale(ctx, 'Recording cash and checks is turned off. Nothing was recorded.');
      return stopSale(ctx, errorText(res, 'The payment was not recorded.'));
    });
  }

  /** Why a live sale cannot start, or an empty string. */
  function saleProblem(ctx, locationId, totalCents, taxable) {
    if (!locationId) return 'Choose the school making the sale.';
    if (taxable && totalCents && payMethod !== 'preview' && !taxReady(locationId)) {
      if (shopTax && shopTax.state === 'error') { shopTax = null; return 'The sales tax rate did not load. Trying again now. Nothing was charged.'; }
      return 'The sales tax rate is still loading. Try again in a moment.';
    }
    if (payMethod !== 'card' || !totalCents) return '';
    var member = buyerRow(ctx);
    if (!member || !isUuid(member.id)) return 'Choose the member whose card you are charging.';
    if (!saved || saved.state === 'loading') return 'Saved payment methods are still loading. Try again in a moment.';
    if (!chosenMethod()) return saved.methods.length ? 'Choose which saved payment method to charge.' : 'There is no saved payment method to charge at ' + schoolName(locationId) + '.';
    return '';
  }

  /** Take sold pieces off the shelf, one line at a time. Resolves to the names that failed. */
  function moveSoldStock(ctx, lines, short, locationId) {
    var failed = [];
    return lines.reduce(function (chain, line) {
      return chain.then(function () {
        var item = books().filter(function (row) { return row.id === line.itemId; })[0];
        if (!item || !isUuid(item.id) || (item.stockQty == null && !(item.locations || []).length)) return null;
        var owed = short.filter(function (row) { return row.itemId === line.itemId && row.variant === (line.variant || ''); })[0];
        var take = line.qty - (owed ? owed.qty : 0);
        if (take < 1) return null;
        return ctx.api('/v1/shop/inventory/adjust', { method: 'POST', body: {
          itemId: item.id, locationId: locationId, reason: 'sold', qty: take, variant: line.variant || '', note: 'POS register',
        } }).then(function (res) { if (!res || !res.ok) failed.push(line.name); });
      });
    }, Promise.resolve()).then(function () { return failed; });
  }

  /** Only what the server said happened. Nothing is said when the school does not email receipts. */
  function receiptText(status) {
    if (status === 'sent') return ' The receipt was emailed.';
    if (status === 'no_email') return ' There is no email on file, so no receipt was sent.';
    return status === 'not_sent' ? ' The receipt email did not go out.' : '';
  }

  function paidNote(ctx, paid, totalCents) {
    if (paid.charged) return ctx.money(totalCents + paid.taxCents) + ' charged to ' + paid.methodLabel + '.' + receiptText(paid.receiptEmail);
    if (paid.amountUnsure) return 'The ' + paid.methodLabel.toLowerCase() + ' payment was saved, but the saved amount may not be ' + ctx.money(totalCents + paid.taxCents) + '. Ask the owner to check it. Do not ring this sale up again.';
    if (paid.reference) return ctx.money(totalCents + paid.taxCents) + ' ' + paid.methodLabel.toLowerCase() + ' recorded.' + receiptText(paid.receiptEmail);
    return 'Sale completed with no charge.';
  }

  function checkout(ctx) {
    if (saleBusy) return;
    var lines = cartLines();
    if (!lines.length) {
      toast(ctx, 'bad', 'Add an item first.');
      return;
    }
    var locationId = sellingSchool(ctx);
    var quote = currentQuote(ctx);
    var live = ctx && ctx.live && ctx.api;
    if (live) {
      var badCode = String(promoCode || '').trim() && !findPromo(promoCode) ? 'That promo code was not found.' : findPromo(promoCode) ? promoProblem(findPromo(promoCode), locationId) : '';
      if (badCode) { stopSale(ctx, badCode + ' Nothing was charged.', saleUnsure); return; }
      var problem = saleProblem(ctx, locationId, quote.totalCents, true);
      if (problem) { stopSale(ctx, problem, saleUnsure); return; }
    }
    var stockLines = lines.map(function (line) { return { itemId: line.itemId, qty: line.qty, variant: line.variant }; });
    var applied = planSale(books(), locationId, stockLines);
    if (!applied.ok) {
      saleNote = applied.error || 'Not enough on hand.';
      toast(ctx, 'bad', saleNote);
      return;
    }
    var shortNote = applied.short.length ? ' Short sizes are on Orders, under Needs ordering.' : '';
    if (!live) {
      commitBooks(applied.items);
      queueShort(ctx, locationId, applied.short);
      cart = [];
      finishSale(ctx, lines, quote, locationId, null, 'Preview sale. Nothing was charged.' + shortNote);
      return;
    }
    saleBusy = true;
    saleNote = '';
    if (ctx.render) ctx.render();
    takePayment(ctx, {
      kind: 'item',
      locationId: locationId,
      quote: quote,
      taxCents: taxOn(quote.totalCents),
      lines: paymentLines(lines, String(locationId).indexOf('goninja') === 0 ? 'gn_retail' : 'retail'),
    }).then(function (paid) {
      if (!paid) return null;
      // The money is settled. Empty the cart now so nothing after this can sell it again.
      cart = [];
      return moveSoldStock(ctx, lines, applied.short, locationId).then(function (failed) {
        if (!failed.length) commitBooks(applied.items);
        else liveKey = '';
        queueShort(ctx, locationId, applied.short);
        paid.stockFailed = failed.length > 0;
        finishSale(ctx, lines, quote, locationId, paid, paidNote(ctx, paid, quote.totalCents) +
          (failed.length ? ' Stock did not update for ' + failed.join(', ') + '. Correct the count in Inventory. Do not ring this sale up again.' : '') + shortNote);
      });
    });
  }

  function saveItem(ctx) {
    var name = readValue('pos-item-name').trim();
    var sku = itemForm && itemForm.id ? itemForm.sku : sanitizeSku(readValue('pos-item-sku'), name);
    var brand = readValue('pos-item-brand') || 'lvlup';
    var pickedCategory = readValue('pos-item-category');
    var category = (!pickedCategory || pickedCategory === KEEP_CATEGORY)
      ? ((itemForm && itemForm.category) || 'Apparel')
      : pickedCategory;
    var description = readValue('pos-item-description').trim() || (itemForm && itemForm.description) || name;
    var photoUrl = readValue('pos-item-photo').trim();
    var priceCents = dollarsToCents(readValue('pos-item-price'));
    var costRaw = readValue('pos-item-cost').trim();
    var costCents = costRaw ? dollarsToCents(costRaw) : null;
    var lowStockAt = Math.max(0, parseInt(readValue('pos-item-low'), 10) || 0);
    var size = readValue('pos-item-size').trim();
    var color = readValue('pos-item-color').trim();
    var rank = readValue('pos-item-rank').trim();
    if (!name) { toast(ctx, 'bad', 'A name is required.'); return; }
    if (!(itemForm && itemForm.id) && !/^[a-z0-9-]{3,40}$/.test(sku)) {
      toast(ctx, 'bad', 'SKU must be 3–40 lowercase letters, numbers, or hyphens.');
      return;
    }
    if (photoUrl && !/^https?:\/\//i.test(photoUrl)) {
      toast(ctx, 'bad', 'Photo must be an http(s) URL.');
      return;
    }
    if (priceCents == null) { toast(ctx, 'bad', 'Enter a price in dollars.'); return; }
    if (costRaw && costCents == null) { toast(ctx, 'bad', 'Enter a cost in dollars, or leave it blank.'); return; }
    var variants = mergedVariants(itemForm && itemForm.variants, size, color, rank);
    var payload = {
      name: name, brand: brand, category: category, priceCents: priceCents, lowStockAt: lowStockAt,
      description: description, fulfillmentModes: (itemForm && itemForm.fulfillmentModes) || ['studio_pickup'],
      variants: variants,
    };
    if (photoUrl) payload.photoUrl = photoUrl;
    else if (!(itemForm && itemForm.id)) payload.photoUrl = null;
    if (itemForm && itemForm.id && itemForm.stockQty !== undefined) payload.stockQty = itemForm.stockQty;
    if (costRaw) payload.costCents = costCents;
    function localSave(id) {
      var next = cloneItems(books());
      var existing = id ? next.filter(function (row) { return row.id === id; })[0] : null;
      if (existing) {
        existing.name = name;
        existing.brand = brand;
        existing.category = category;
        existing.description = description;
        existing.priceCents = priceCents;
        existing.costCents = costRaw ? costCents : existing.costCents;
        existing.lowStockAt = lowStockAt;
        existing.photoUrl = photoUrl || existing.photoUrl || '';
        existing.variants = variants.length ? variants : (existing.variants || []);
      } else {
        next.unshift({
          id: id || ('pos-' + Date.now()), sku: sku, name: name, brand: brand, category: category,
          description: description, priceCents: priceCents, costCents: costRaw ? costCents : null,
          lowStockAt: lowStockAt, variants: variants, stockQty: 0, locations: [], photoUrl: photoUrl || '',
        });
      }
      commitBooks(next);
      itemForm = null;
      toast(ctx, 'ok', 'Saved on this register. Nothing was charged.');
    }
    if (!(ctx && ctx.live && ctx.api) || (itemForm && itemForm.id && !isUuid(itemForm.id))) {
      localSave(itemForm && itemForm.id);
      return;
    }
    if (itemForm && itemForm.id) payload.id = itemForm.id;
    else payload.sku = sku;
    ctx.api('/v1/shop/inventory', { method: 'POST', body: payload }).then(function (res) {
      if (res && (res.ok || res.status === 201) && res.body && res.body.item) {
        var saved = normalizeLive(res.body.item);
        var next = (liveItems || []).filter(function (row) { return row.id !== saved.id; }).map(function (row) { return row; });
        next.unshift(saved);
        liveItems = next;
        itemForm = null;
        toast(ctx, 'ok', 'Saved to the catalog. Nothing was charged.');
      } else if (res && res.demo) {
        localSave(itemForm && itemForm.id);
      } else {
        var message = res && res.body && res.body.error && res.body.error.message;
        toast(ctx, 'bad', message || 'The item was not saved.');
      }
    });
  }

  function saveAdjust(ctx) {
    if (!adjustForm) return;
    var locationId = readValue('pos-adj-school') || 'waunakee';
    var reason = readValue('pos-adj-reason') || 'received';
    var qty = parseInt(readValue('pos-adj-qty'), 10);
    var toLocationId = readValue('pos-adj-to');
    var note = readValue('pos-adj-note').trim();
    if (!qty || qty < 1) { toast(ctx, 'bad', 'Enter a quantity.'); return; }
    var spec = { reason: reason, locationId: locationId, qty: qty };
    if (reason === 'adjust') spec.delta = qty;
    if (reason === 'transfer') spec.toLocationId = toLocationId;
    var item = books().filter(function (row) { return row.id === adjustForm.itemId; })[0];
    if (!item) return;
    var applied = applyStockMove(item, spec);
    if (!applied.ok) { toast(ctx, 'bad', applied.error); return; }
    function localApply() {
      var next = cloneItems(books());
      next.forEach(function (row) {
        if (row.id !== item.id || applied.skipped) return;
        row.stockQty = applied.stockQty;
        row.locations = applied.locations;
      });
      commitBooks(next);
      adjustForm = null;
      toast(ctx, 'ok', applied.skipped ? 'That item is not stock-tracked.' : 'Stock updated. Nothing was charged.');
    }
    if (!(ctx && ctx.live && ctx.api) || !isUuid(item.id)) {
      localApply();
      return;
    }
    var body = {
      itemId: item.id, locationId: locationId, reason: reason, qty: qty, note: note,
    };
    if (reason === 'adjust') body.delta = qty;
    if (reason === 'transfer') body.toLocationId = toLocationId;
    ctx.api('/v1/shop/inventory/adjust', { method: 'POST', body: body }).then(function (res) {
      if (res && res.ok && res.body && res.body.persisted) {
        var next = cloneItems(books());
        next.forEach(function (row) {
          if (row.id !== item.id) return;
          row.stockQty = res.body.stockQty;
          row.locations = res.body.locations || row.locations;
        });
        commitBooks(next);
        adjustForm = null;
        toast(ctx, 'ok', 'Stock updated. Nothing was charged.');
      } else if (res && res.demo) {
        localApply();
      } else {
        var message = res && res.body && res.body.error && res.body.error.message;
        toast(ctx, 'bad', message || 'Stock was not changed. Nothing was charged.');
      }
    });
  }

  function onInput(event) {
    var id = event && event.target ? event.target.id : '';
    if (id === 'pos-q') { productQuery = event.target.value; return true; }
    if (id === 'pos-member-q') { memberQuery = event.target.value; return true; }
    if (id === 'pos-inv-q') { invQuery = event.target.value; return true; }
    if (id === 'pos-promo') { promoCode = event.target.value; return true; }
    if (id === 'pos-item-photo') {
      if (itemForm) itemForm.photoUrl = event.target.value;
      var preview = typeof document !== 'undefined' ? document.getElementById('pos-item-photo-preview') : null;
      if (preview) {
        var url = String(event.target.value || '').trim();
        var safe = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        preview.innerHTML = /^https?:\/\//i.test(url)
          ? '<img class="pos-thumb" alt="" src="' + safe + '" onerror="this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'pos-thumb pos-thumb-fallback\'}))"><span class="meta">Optional photo. Leave blank to keep the current picture on edit.</span>'
          : '<span class="pos-thumb pos-thumb-fallback" aria-hidden="true"></span><span class="meta">Optional photo. Leave blank to keep the current picture on edit.</span>';
      }
      return false;
    }
    if (event.target && event.target.getAttribute && event.target.getAttribute('data-act') === 'pos-desk-one') {
      setDeskStatus([event.target.getAttribute('data-id')], event.target.value);
      return true;
    }
    if (id === 'pos-variant' || (event.target && event.target.getAttribute && event.target.getAttribute('data-act') === 'pos-variant')) {
      picks[event.target.getAttribute('data-id')] = event.target.value;
      return false;
    }
    return false;
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('pos-') !== 0) return false;
    if (act === 'pos-retry') { clearLoadError(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-tab') {
      var nextTab = el.getAttribute('data-tab');
      view = nextTab === 'inventory' || nextTab === 'fulfillment' || nextTab === 'sales' ? nextTab : 'register';
      itemForm = null;
      adjustForm = null;
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (saleBusy && ['pos-school', 'pos-pay', 'pos-guest', 'pos-member', 'pos-add', 'pos-remove', 'pos-saved', 'pos-misc'].indexOf(act) >= 0) return true;
    if (act === 'pos-new-sale') { cart = []; miscDraft = null; miscOpen = false; saleNote = ''; clearSaleState(); clearSaved(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-saved') { savedId = el.getAttribute('data-id') || ''; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-saved-retry') { clearSaved(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-school') { saleSchool = el.getAttribute('data-id') || ''; miscDraft = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-pay') { payMethod = el.getAttribute('data-id') || 'cash'; clearSaved(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-guest') { buyer = { kind: 'guest', id: '' }; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-member') { buyer = { kind: 'member', id: el.getAttribute('data-id') || '' }; clearSaved(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-add') {
      var id = el.getAttribute('data-id');
      var item = books().filter(function (row) { return row.id === id; })[0];
      if (!item) return true;
      var variant = picks[id] || variantLabel((item.variants || [])[0]) || '';
      var existing = cart.filter(function (line) { return line.itemId === id && line.variant === variant; })[0];
      if (existing) existing.qty += 1;
      else cart.push({ itemId: id, variant: variant, qty: 1 });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-remove') {
      cart.splice(Number(el.getAttribute('data-index')), 1);
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-checkout') { checkout(ctx); return true; }
    if (act === 'pos-misc') { miscOpen = !miscOpen; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-misc-save') { saveMisc(ctx); return true; }
    if (act === 'pos-desk-school') { deskSchool = el.getAttribute('data-id') || 'all'; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-filter') { deskFilter = el.getAttribute('data-id') || 'open'; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-check') {
      var cid = el.getAttribute('data-id');
      deskSelected[cid] = !deskSelected[cid];
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-desk-bulk') {
      var ids = Object.keys(deskSelected).filter(function (id) { return deskSelected[id]; });
      if (!ids.length) { toast(ctx, 'bad', 'Select a line first.'); return true; }
      var status = readValue('pos-desk-bulk') || 'ordered';
      setDeskStatus(ids, status);
      toast(ctx, 'ok', 'Status saved. Nothing was charged.');
      return true;
    }
    if (act === 'pos-inv-filter') { invFilter = el.getAttribute('data-id') || 'all'; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-new') {
      itemForm = { brand: 'lvlup', category: 'Apparel', lowStockAt: 5, priceDollars: '', costDollars: '', description: '', photoUrl: '', variants: [], fulfillmentModes: ['studio_pickup'] };
      adjustForm = null;
      view = 'inventory';
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-edit') {
      var edit = books().filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (!edit) return true;
      var first = (edit.variants || [])[0] || {};
      itemForm = {
        id: edit.id, sku: edit.sku, name: edit.name, brand: edit.brand, category: edit.category,
        description: edit.description || '', photoUrl: edit.photoUrl || edit.photo_url || '',
        priceDollars: (edit.priceCents / 100).toFixed(2),
        costDollars: edit.costCents == null ? '' : (edit.costCents / 100).toFixed(2),
        lowStockAt: edit.lowStockAt, size: first.size || '', color: first.color || '', rank: first.rank || '',
        variants: edit.variants || [], stockQty: edit.stockQty, fulfillmentModes: edit.fulfillmentModes || ['studio_pickup'],
      };
      view = 'inventory';
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-item-cancel') { itemForm = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-item-save') { saveItem(ctx); return true; }
    if (act === 'pos-adjust') { adjustForm = { itemId: el.getAttribute('data-id') }; itemForm = null; view = 'inventory'; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-adj-cancel') { adjustForm = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-adj-save') { saveAdjust(ctx); return true; }
    if (act === 'pos-variant') { picks[el.getAttribute('data-id')] = el.value || el.getAttribute('data-variant') || ''; return true; }
    return false;
  }

  function ownsHash(hash) {
    return hash === '#pos' || hash === '#register' || hash === '#inventory' || hash === '#fulfillment';
  }

  function openHash(hash) {
    if (hash === '#inventory') view = 'inventory';
    else if (hash === '#fulfillment') view = 'fulfillment';
    else view = 'register';
    return true;
  }

  function openTab(next) {
    if (next === 'inventory' || next === 'fulfillment' || next === 'sales') view = next;
    else view = 'register';
  }

  function saveMisc(ctx) {
    if (saleBusy) return;
    var draft = miscDraft = {
      total: 0,
      desc: readValue('pos-misc-desc').trim(),
      amount: readValue('pos-misc-amt').trim(),
      locationId: readValue('pos-misc-school') || sellingSchool(ctx),
      cat: readValue('pos-misc-cat'),
      note: readValue('pos-misc-note').trim(),
      taxable: isChecked('pos-misc-tax'),
    };
    var cents = dollarsToCents(draft.amount);
    if (!draft.desc) { toast(ctx, 'bad', 'Add a description.'); return; }
    if (cents == null || cents <= 0) { toast(ctx, 'bad', 'Enter an amount.'); return; }
    var quote = quoteCart([{ priceCents: cents, qty: 1 }], null);
    var lines = [{ name: draft.desc, variant: draft.cat ? (MISC_CATS.filter(function (row) { return row[0] === draft.cat; })[0] || ['', ''])[1] : '', qty: 1, priceCents: cents }];
    function done(paid, note) {
      miscOpen = false;
      miscDraft = null;
      finishSale(ctx, lines, quote, draft.locationId, paid, (draft.note ? draft.note + ' ' : '') + note);
    }
    if (!(ctx && ctx.live && ctx.api)) { done(null, 'Nothing was charged.'); return; }
    var problem = saleProblem(ctx, draft.locationId, cents, draft.taxable);
    if (problem) { stopSale(ctx, problem, saleUnsure); return; }
    var taxCents = draft.taxable && payMethod !== 'preview' ? taxOn(cents) : 0;
    // Show the full total and the card, then charge on the next tap.
    if (payMethod === 'card') {
      var total = cents + taxCents;
      var agreed = savedId + '|' + total;
      draft.total = total;
      if (miscAgreed !== agreed) {
        miscAgreed = agreed;
        saleNote = '';
        if (ctx.render) ctx.render();
        return;
      }
    }
    saleBusy = true;
    saleNote = '';
    if (ctx.render) ctx.render();
    takePayment(ctx, {
      kind: 'misc',
      locationId: draft.locationId,
      quote: quote,
      note: draft.note,
      taxCents: taxCents,
      lines: paymentLines(lines, miscRevenue(draft.cat, draft.locationId)),
    }).then(function (paid) {
      if (paid) done(paid, paidNote(ctx, paid, cents));
    });
  }

  /** Open the register on a member, ready to charge their saved card. */
  function startCharge(memberId, locationId) {
    view = 'register';
    buyer = { kind: 'member', id: memberId };
    memberQuery = '';
    if (locationId) saleSchool = locationId;
    payMethod = 'card';
    miscOpen = true;
    miscDraft = null;
    saleNote = '';
    receipt = null;
    clearSaved();
  }

  root.CrmPosDesk = {
    page: page,
    handle: handle,
    ownsHash: ownsHash,
    openHash: openHash,
    openTab: openTab,
    startCharge: startCharge,
    pull: pull,
    clearLoadError: clearLoadError,
    onInput: onInput,
    reset: reset,
    quoteCart: quoteCart,
    applySaleToStock: applySaleToStock,
    planSale: planSale,
    applyDeskStatuses: applyDeskStatuses,
    deskCounts: deskCounts,
    miscRevenue: miscRevenue,
    applyStockMove: applyStockMove,
    sampleItems: sampleItems,
    locationStatus: locationStatus,
    gymdeskCatalog: gymdeskCatalog,
    sanitizeSku: sanitizeSku,
    categoryChoices: categoryChoices,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
