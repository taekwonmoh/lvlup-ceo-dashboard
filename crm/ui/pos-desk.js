/* Staff POS register, Pro Shop orders, and inventory.
   Sample catalog only until Live mode loads /v1/shop/inventory.
   Live, a sale is noted, the money is taken, and then stock moves (POST
   /v1/pro-shop/sales/stock). A sale that stops in between is listed on Orders. Card on file charges the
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
    ['received', 'Received a delivery'],
    ['count', 'Set the count to'],
    ['damaged', 'Damaged or lost'],
    ['assigned', 'Assign to a school'],
    ['transfer', 'Move to another school'],
    ['adjust', 'Add or take away'],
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
  var FIND_ROWS = 8;
  var invQuery = '';
  var invFilter = 'all';
  var cart = [];
  var custom = null; // The custom price list, when that switch is on.
  var customKey = null;
  var pricesOpen = false;
  var picksKey = null;
  var picksOn = false;
  var picksOpen = false;
  /** 'none' until somebody says who is paying, 'guest' for a walk-in, or 'member'. `row` is the member's name and school, kept for a student the loaded list does not have. */
  var buyer = nobody();
  var promoCode = '';
  /** The promo code that was applied with discount rules on (shop-discount-cart.js). '' while they are off. */
  var promoApplied = '';
  /** The server said discount rules are on for this login. Set on every draw of the register and at every sale. */
  var ruled = false;
  /** The sale being rung up comes to $0.00 with discount rules on, so no payment is part of it. */
  var saleFree = false;
  /** '' until a way to pay is picked. Never cash by itself. */
  var payMethod = '';
  /** Staff tapped a way to pay. Until then the register follows the buyer. */
  var payPicked = false;
  /** The name search is open. */
  var finding = false;
  /** Phone and iPad upright: the cart is a sheet, and it is up. */
  var cartOpen = false;
  /** The cart comes to $0.00, so there is no card to ask for. Set on every draw. */
  var nothingDue = false;
  /** The register was just opened, so the page starts at the top, where it says who is paying. */
  var toTop = false;
  /** The item whose sizes are showing, and the size staff tapped that has none left. */
  var sizesFor = '';
  var noneLeft = '';
  /** When the last item went in the cart, for the word "Added". */
  var addedAt = 0;
  var saleSchool = '';
  var receipt = null;
  var liveDeskBoot = typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true;
  var items = liveDeskBoot ? [] : cloneItems(SEED);
  var liveItems = liveDeskBoot ? [] : null;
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
  var promos = liveDeskBoot ? [] : [SAMPLE_PROMO];
  var promosFailed = false;
  /** Schools this staff member may sell and count for. Null until the catalog loads. */
  var mySchools = null;
  /** Cards shown on the register and in Inventory. */
  var PAGE_SIZE = 24;
  var shown = PAGE_SIZE;
  var saleNote = '';
  /** What the note asked staff to choose. Once they choose, the note is over. */
  var saleAsk = '';
  /** The payment was just stopped, so the reason has to be in view. */
  var noteNew = false;
  var deskLines = liveDeskBoot ? [] : cloneItems(SEED_DESK);
  /** '' means load it the next time Orders is shown. */
  var deskState = '';
  var deskError = '';
  var deskMore = false;
  var deskBusy = false;
  /** Paid sales whose stock step never finished. */
  var openSales = [];
  /** Read them again the next time the register is drawn. Somebody just opened it, or a sale was left behind. */
  var askOpen = false;
  var dropKey = '';
  var orderForm = null;
  var deskFilter = 'open';
  /** '' follows the school picked at the top of the page. */
  var deskSchool = '';
  var deskSelected = {};
  /** The school the ticks were made at. */
  var deskShown = '';
  /** A cancel of an order paid in the app has to say what happens to the money: { id, why, note }. Null when nobody is asked. */
  var deskAsk = null;
  /** What the student at the register still has to pick up from an app order, by member id: { state, lines }. */
  var appOwed = {};
  /** The context of the last draw. Select changes arrive without one. */
  var lastCtx = null;
  var miscOpen = false;
  var miscDraft = null;
  var miscAgreed = '';
  /** What the register was opened to take: a tuition payment from a profile, or an event spot from a roster. The form is then for that one thing. */
  var due = null;
  // One number per sale. The server charges a number once, so a second tap cannot charge twice.
  var saleKey = '';
  var saleBusy = false;
  /** 'charge' or 'cash' after an answer that does not say whether the money moved. 'charged' when an earlier try already took it. */
  var saleUnsure = '';
  /**
   * An earlier charge like this one: { invoice, sale, paid }. Nobody knows if it went through, or `paid` says it did:
   * { saleKey, hasStock }. Tapping the button again for that very sale says it is a second one.
   */
  var saleTwin = null;
  /** The first charge was looked up and it is still not known, or could not be. The next tap on Start a new sale leaves it. */
  var mayLeave = false;
  /** The same charge, kept until this sale is over or is for somebody else: { invoice, buyerId }. Cash could pay it a second time. */
  var unclearCard = null;
  /** The last saved card was declined, so a different card is offered under the reason. */
  var offerNew = false;
  /**
   * The try that is on its way, or whose answer never came: { payer, school, cents, shown, run }. `run` sends that very
   * try again: the same buyer, card, school, items, and total. Nothing on the page can change it. Gone with the sale.
   */
  var sent = null;
  /**
   * A charge this tab sent before the page was loaded again: { key, cents, at, state, said }. state: '' while nobody
   * knows yet, and nothing else is charged then. 'done' or 'look' once it is known, or once it is up to a person.
   */
  var earlier = null;
  var earlierRead = false;
  /** The buyer's saved methods at the school making the sale. */
  var saved = null;
  var savedId = '';
  /** Somebody left with items in the cart and came back. Ask before going on. */
  var askResume = false;
  /** The register was just opened for one student or one payment, so opening its page is not a new visit. */
  var filledIn = false;
  /** This visit was already looked at, so the draw right after does not do it again. */
  var arrived = false;
  /** False while a finished sale has not been on the screen yet. */
  var answerSeen = true;
  /** The school at the top of the page, and the login, when the register was last drawn. */
  var drawnFor = null;

  /** The form for a card that is not saved, in pos-card.js. The register works without that file. */
  function cardForm() { return root.CrmPosCard || null; }
  function clearCard() { if (cardForm()) cardForm().clear(); }

  /** An owner turned on new cards at the school making the sale, and the page has the form for it. */
  function newCardOn(ctx) {
    return !!(ctx && ctx.live && cardForm() && shopTax && shopTax.key === sellingSchool(ctx) && shopTax.newCard);
  }

  function nobody() { return { kind: 'none', id: '' }; }

  /** A member whose name came with the payment, so it is known even when the student list is not. */
  function named(id, name) { return { kind: 'member', id: id, row: name ? { id: id, first: name, last: '', school: '' } : null }; }

  /** A charge or a payment is on its way, or its answer never came. Nothing may empty the sale then. */
  function waiting() { return saleBusy || locked(); }

  /** Its answer never came. Only checking it, or starting a new sale, is left. */
  function locked() { return saleUnsure === 'charge' || saleUnsure === 'cash' || saleUnsure === 'free'; }

  /**
   * An empty register: no buyer, no card, no items, no promo, no note, no open question. The one
   * place a sale is put away. While a charge has no answer it does nothing and returns false.
   */
  function resetSale() {
    if (waiting()) return false;
    cart = [];
    buyer = nobody();
    cashPayers = null;
    memberQuery = '';
    promoCode = '';
    promoApplied = '';
    if (root.CrmShopDiscountCart) root.CrmShopDiscountCart.saleOver();
    payMethod = '';
    payPicked = false;
    finding = false;
    saleNote = '';
    receipt = null;
    answerSeen = true;
    miscDraft = null;
    miscOpen = false;
    due = null;
    cartOpen = false;
    sizesFor = '';
    noneLeft = '';
    if (root.CrmShopCustom) root.CrmShopCustom.drop('desk');
    addedAt = 0;
    askResume = false;
    clearSaleState();
    clearSaved();
    clearCard();
    return true;
  }

  /** Somebody opened the register. An unfinished cart waits for an answer. Anything else starts empty. */
  function arrive() {
    arrived = true;
    toTop = true;
    askOpen = true;
    if (filledIn) { filledIn = false; return; }
    if (waiting()) return;
    if (cart.length) { askResume = true; return; }
    // The answer to a sale that finished while the page was elsewhere is shown once.
    var kept = answerSeen ? null : { receipt: receipt, note: saleNote };
    resetSale();
    saleSchool = '';
    if (kept) { receipt = kept.receipt; saleNote = kept.note; answerSeen = false; cartOpen = true; }
  }

  /** The person in a sign-in token. A renewed token is still the same person. */
  function whoSignedIn(ctx) {
    var token = ctx && typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    var part = token.split('.')[1];
    if (!part || typeof root.atob !== 'function') return token ? 'someone' : '';
    try {
      var claims = JSON.parse(root.atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return String(claims.email || claims.sub || 'someone');
    } catch (err) { return 'someone'; }
  }

  /** Runs on every draw of the page: another school or another login never sees the last sale. */
  function lookWho(ctx) {
    var now = { school: ctx && ctx.schoolId ? String(ctx.schoolId() || '') : '', who: whoSignedIn(ctx) };
    var before = drawnFor;
    drawnFor = now;
    if (before && (before.school !== now.school || before.who !== now.who) && resetSale()) saleSchool = '';
    // staff.js puts the new page in place after this returns, so the old one says where staff were.
    var away = typeof document !== 'undefined' && typeof document.getElementsByClassName === 'function' && !document.getElementsByClassName('pos-page').length;
    if (away && !arrived) arrive();
    arrived = false;
    filledIn = false;
    if (toTop && root.scrollTo) Promise.resolve().then(function () { root.scrollTo(0, 0); });
    toTop = false;
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('click', function (event) {
      var el = event.target && event.target.closest ? event.target.closest('[data-act]') : null;
      if (el && el.getAttribute('data-act') === 'sign-out' && resetSale()) saleSchool = '';
    });
  }
  /** A family with two payers: whose cash or check it is. Asked only when the server says there are two. */
  var cashPayers = null; // { memberId, choices, picked }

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
    invQuery = '';
    invFilter = 'all';
    saleBusy = false;
    saleUnsure = '';
    earlier = null;
    earlierRead = false;
    resetSale();
    saleSchool = '';
    filledIn = false;
    arrived = false;
    drawnFor = null;
    items = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : sampleItems();
    liveItems = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : null;
    liveKey = '';
    liveShopState = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? 'idle' : '';
    liveShopError = '';
    itemForm = null;
    adjustForm = null;
    promos = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : [SAMPLE_PROMO];
    deskLines = (typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true) ? [] : cloneItems(SEED_DESK);
    deskState = '';
    deskError = '';
    deskMore = false;
    deskBusy = false;
    openSales = [];
    askOpen = false;
    dropKey = '';
    orderForm = null;
    if (root.CrmSalesDesk) root.CrmSalesDesk.reset();
    if (root.CrmShopDiscountAdmin) root.CrmShopDiscountAdmin.reset();
    if (root.CrmUpgradePromoAdmin) root.CrmUpgradePromoAdmin.reset();
    if (root.CrmShopDiscountCart) root.CrmShopDiscountCart.reset();
    ruled = false;
    deskFilter = 'open';
    deskSchool = '';
    deskSelected = {};
    deskAsk = null;
    appOwed = {};
    promosFailed = false;
    mySchools = null;
    shown = PAGE_SIZE;
  }

  function liveDeskNow() {
    return typeof globalThis !== 'undefined' && globalThis.CRM_LIVE_DESK === true;
  }

  function gymdeskCatalog(rows) {
    var list = Array.isArray(rows) ? rows : [];
    return list.filter(function (item) {
      if (!item) return false;
      // The server says which rows are still untouched samples. An older one does not say, so go by the code.
      if (item.sample == null ? SEED_SKUS[item.sku] && !item.gymdeskProductId : item.sample) return false;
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


  function books() {
    if (liveDeskNow()) return gymdeskCatalog(liveItems || []);
    return liveItems || items;
  }

  function findItem(id) {
    return books().filter(function (row) { return row.id === id; })[0] || null;
  }

  /** Put saved rows from the server in place of the old ones. */
  function putItems(rows) {
    var next = books().slice();
    rows.forEach(function (row) {
      var at = next.map(function (old) { return old.id; }).indexOf(row.id);
      if (at < 0) next.unshift(row);
      else next[at] = row;
    });
    commitBooks(next);
  }

  /** New counts after a sale, a delivery, or a stock change. */
  function putCounts(counts) {
    (counts || []).forEach(function (count) {
      var item = findItem(count.itemId);
      if (item) putItems([Object.assign({}, item, { stockQty: count.stockQty, locations: count.locations || [] })]);
    });
  }

  /** One card per product. The register picks the row this school has pieces of. */
  function cards(rows, schoolId) {
    return root.CrmShopGroups.groupItems(rows, function (item) { return onHand(item, schoolId); });
  }

  /** What is left here after what is already in this cart. Null when nobody counts the item. */
  function left(item, schoolId) {
    var have = schoolId ? onHand(item, schoolId) : null;
    if (have == null) return null;
    return Math.max(0, have - cart.reduce(function (sum, line) { return sum + (line.itemId === item.id ? line.qty : 0); }, 0));
  }

  function priceText(money, card) {
    return card.minPriceCents === card.maxPriceCents ? money(card.minPriceCents) : money(card.minPriceCents) + ' to ' + money(card.maxPriceCents);
  }

  function schoolRows() {
    var side = root.CrmSide; // LVLUP or Go Ninja: only the locations of the side on the screen
    return SCHOOLS.filter(function (row) { return (!mySchools || mySchools.indexOf(row[0]) >= 0) && (!side || side.holds(row[0])); });
  }

  function moreButton(total) {
    return total > shown ? '<button type="button" class="big pos-more" data-act="pos-more">Show more (' + (total - shown) + ' left)</button>' : '';
  }

  /** What is typed in a form right now, so a redraw keeps it. A form just opened shows its own value. */
  function typed(form, id, value) {
    var node = !form.fresh && typeof document !== 'undefined' ? document.getElementById(id) : null;
    return node ? node.value : (value == null ? '' : value);
  }

  function options(rows, picked, esc) {
    return rows.map(function (row) {
      return '<option value="' + esc(row[0]) + '"' + (row[0] === picked ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('');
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
    return root.CrmShopGroups.variantLabel(variant);
  }

  /** The label without its color name, which has its own box: "Navy, YM" is "YM". */
  function sizeText(variant) {
    var color = String((variant && (variant.colorName || variant.color)) || '').toLowerCase();
    var label = variantLabel(variant);
    var parts = label.split(/\s*,\s*|\s+\/\s+/);
    var rest = parts.filter(function (part) { return part.toLowerCase() !== color; });
    return rest.length < parts.length ? rest.join(', ') : label;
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

  function promoDay(value) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric' }).format(new Date(value));
  }

  /**
   * The promo typed in the cart, or why it cannot be used. Same rules as promoProblem in
   * crm/src/shop-promos.ts.
   */
  function promoFor(locationId) {
    var key = String(promoCode || '').trim().toUpperCase();
    // With discount rules on, the server reads the code (shop-discount-cart.js). The old list is not used.
    if (!key || ruled) return { promo: null, problem: '' };
    if (promosFailed) return { promo: null, problem: 'Promo codes did not load. Refresh the page to use one.' };
    var row = promos.filter(function (promo) { return String(promo.code).toUpperCase() === key; })[0];
    var gn = String(locationId || '').indexOf('goninja') === 0;
    var problem = !row ? 'That promo code was not found.'
      : row.active === false ? 'That promo code is turned off.'
      : row.startsAt && new Date(row.startsAt) > new Date() ? 'That promo code starts ' + promoDay(row.startsAt) + '.'
      : row.endsAt && new Date(row.endsAt) < new Date() ? 'That promo code ended ' + promoDay(row.endsAt) + '.'
      : locationId && row.brand && row.brand !== 'shared' && row.brand !== (gn ? 'goninja' : 'lvlup')
        ? 'That promo code is only for ' + (row.brand === 'goninja' ? 'Go Ninja' : 'LVLUP') + ' schools.' : '';
    return { promo: problem ? null : row, problem: problem };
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
      if (line.made) continue; // Nothing leaves the shelf. The server puts it on Orders.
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

  /** Nobody knows yet if the card of this app order was charged. It is not paid until somebody does. */
  function notPaidYet(line) {
    return line.fromApp === true && !!line.appOrder && line.appOrder.unpaid === true;
  }

  /** Paid in the members app and on the shelf: staff still have to set it aside for the family. */
  function needsFulfilling(line) {
    return line.fromApp === true && line.status === 'received' && !notPaidYet(line);
  }

  /** What the school still has for this one piece. The server sends it once money went back on the payment. */
  function pieceLeft(line) {
    var paid = line.appOrder || {};
    return typeof paid.lineLeftCents === 'number' ? paid.lineLeftCents : paid.leftCents || 0;
  }

  /** Money that went back by amount on the payment covers this piece, so a cancel can name it. */
  function moneyIsBack(line) {
    var paid = line.appOrder || {};
    return !!paid.paymentRef && pieceLeft(line) > 0 && (paid.backCents || 0) >= pieceLeft(line);
  }

  /** An open order paid in the app with this piece's money still at the school. A cancel has to say what happens to it. */
  function owesAnswer(line) {
    return line.fromApp === true && deskOpen(line.status) && !!line.appOrder && line.appOrder.leftCents > 0 && pieceLeft(line) > 0;
  }

  function deskCounts(lines) {
    var counts = { open: 0 };
    DESK_STATUSES.forEach(function (pair) { counts[pair[0]] = 0; });
    (lines || []).forEach(function (line) {
      counts[line.status] = (counts[line.status] || 0) + 1;
      if (deskOpen(line.status)) counts.open += 1;
      if (needsFulfilling(line)) counts.needs_fulfilling = (counts.needs_fulfilling || 0) + 1;
    });
    return counts;
  }

  /** Sample orders only. Live, the server moves the lines and the stock (src/pos-fulfillment.ts). */
  function applyDeskStatuses(lines, ids, status, actor, at) {
    var received = [];
    var handed = [];
    var next = (lines || []).map(function (line) {
      if (ids.indexOf(line.id) < 0 || !deskOpen(line.status) || line.status === status) return line;
      var move = { itemId: line.itemId, locationId: line.locationId, qty: line.qty || 1 };
      var added = !!line.stockAdded;
      if (status === 'received' && line.itemId && !added) { received.push(move); added = true; }
      if (status === 'picked_up' && added) handed.push(move);
      return Object.assign({}, line, { status: status, actor: actor, statusAt: at, stockAdded: added });
    });
    return { lines: next, received: received, handed: handed };
  }

  function miscRevenue(cat, locationId) {
    var gn = String(locationId || '').indexOf('goninja') === 0;
    if (cat === 'event') return gn ? 'gn_events' : 'events';
    if (cat === 'private_lesson') return 'private_lessons';
    return gn ? 'gn_retail' : 'retail';
  }

  function fullName(row) { return ((row.first || '') + ' ' + (row.last || '')).trim(); }

  function buyerLabel(ctx) {
    if (buyer.kind !== 'member') return (buyer.kind === 'guest' && due && due.who) || 'Walk-in';
    var row = buyerRow(ctx);
    // saleProblem stops this sale. It is never a walk-in's.
    return row ? fullName(row) : 'Student';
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
      if (delta < 0 && !locations.some(function (row) { return row.locationId === locationId; })) {
        if (stockQty - locations.reduce(function (n, row) { return n + row.qty; }, 0) + delta < 0) return { ok: false, error: 'That would take stock below zero.', skipped: false };
        return { ok: true, skipped: false, stockQty: stockQty + delta, locations: locations, error: '' };
      }
      if (readQty(locationId) + delta < 0) return { ok: false, error: 'That school does not have enough on hand.', skipped: false };
      writeQty(locationId, readQty(locationId) + delta);
      return { ok: true, skipped: false, stockQty: stockQty + delta, locations: locations, error: '' };
    }
    if (reason === 'count') {
      var counted = Number(spec.counted);
      if (!isFinite(counted) || Math.floor(counted) !== counted || counted < 0 || counted > 9999) {
        return { ok: false, error: 'Enter the number you counted, 0 or more.', skipped: false };
      }
      var free = Math.max(0, (stockQty || 0) - locations.reduce(function (n, row) { return n + row.qty; }, 0));
      var more = counted - readQty(locationId);
      stockQty = (stockQty || 0) + (more > 0 ? Math.max(0, more - free) : more);
      writeQty(locationId, counted);
      return { ok: true, skipped: false, stockQty: stockQty, locations: locations, error: '' };
    }
    var qty = positive();
    if (!qty) return { ok: false, error: 'Quantity must be a whole number from 1 to 9999.', skipped: false };
    if (reason === 'assigned') {
      var left = (stockQty || 0) - locations.reduce(function (n, row) { return n + row.qty; }, 0);
      if (left < qty) return { ok: false, error: 'Only ' + Math.max(0, left) + ' are not at a school yet.', skipped: false };
      writeQty(locationId, readQty(locationId) + qty);
      return { ok: true, skipped: false, stockQty: stockQty, locations: locations, error: '' };
    }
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
    // A try without an answer stays at its school, whatever is picked at the top of the page.
    if (sent && waiting()) return sent.school;
    if (saleSchool) return saleSchool;
    if (mySchools && mySchools.length === 1) return mySchools[0];
    var scope = ctx && ctx.schoolId ? ctx.schoolId() : 'waunakee';
    // Live, the school picks the stock and the bank account the money lands in. Never guess it.
    if (!scope || scope === 'all') return ctx && ctx.live ? '' : 'waunakee';
    return scope;
  }

  /* ---- discounts with rules (shop-discount-cart.js). None of this does anything while that switch is off. ---- */

  /** The student who pays, when the CRM knows them. */
  function buyerUuid() { return buyer.kind === 'member' && isUuid(buyer.id) ? buyer.id : ''; }

  /** The discount page, once the server said discount rules are on. Null otherwise, and the register is as it was. */
  function rules(ctx) {
    var hook = root.CrmShopDiscountCart;
    ruled = !!(hook && ctx && ctx.live && ctx.api && hook.on(ctx, sellingSchool(ctx), buyerUuid()));
    return ruled ? hook : null;
  }

  /** What the discount page borrows. The cart is the live one: a discount is kept on its own line. */
  function discountShop(ctx) {
    var schoolId = sellingSchool(ctx);
    return {
      cart: cart, lines: cartLines(), schoolId: schoolId, memberId: buyerUuid(), saleKey: saleKey, frozen: waiting(),
      typedCode: promoCode, code: promoApplied, mayMake: String(schoolId || '').indexOf('goninja') !== 0 && !!custom && !!root.CrmShopCustom,
      item: findItem,
      left: function (item) { return left(item, schoolId); },
      sizes: function (itemId) { return ((findItem(itemId) || {}).variants || []).map(variantLabel).filter(Boolean); },
      /** Every item and size on the register at this school. */
      choices: function () {
        var out = [];
        cards(books().filter(function (item) { return item.active !== false; }), schoolId).forEach(function (card) {
          card.options.forEach(function (option) { out.push({ itemId: option.itemId, variant: option.variant, label: option.variant ? option.label : '' }); });
        });
        return out;
      },
      setCode: function (code) { promoApplied = code; },
      clearTyped: function () { promoCode = ''; },
      changed: dropTwin,
      /** One piece of an item with its discount, on a line of its own. */
      add: function (itemId, variant, discount) {
        if (receipt) { receipt = null; saleNote = ''; cartOpen = false; }
        dropTwin();
        cart.push({ itemId: itemId, variant: variant, qty: 1, discount: discount });
        addedAt = Date.now();
      },
      openCustom: function () { openCustom(ctx); },
    };
  }

  /** A discount was used or taken back, so what a student is owed and the report are read again. */
  function discountsChanged() {
    if (root.CrmShopDiscountCart) root.CrmShopDiscountCart.changed();
    if (root.CrmShopDiscountAdmin) root.CrmShopDiscountAdmin.changed();
  }

  /** The discount cards get the same page, the schools of this login, and the way to a sale in the Sales list. */
  function adminCtx(ctx) {
    return Object.assign({}, ctx, {
      schools: function () { return mySchools || []; },
      openDiscountSale: root.CrmSalesDesk && root.CrmSalesDesk.openFree ? function (key) { view = 'sales'; root.CrmSalesDesk.openFree(ctx, key); } : undefined,
    });
  }

  /* ---- a page that is loaded again while a card is being charged ---- */

  var STARTED = 'crm-register-charge';
  var STILL_ASKING = 'A charge was just started before this page was loaded again. Wait for the answer before you charge again.';
  var LATE = 65000; // by then the unfinished sales list has it too, and a person has to look

  /** Kept in this tab only: the sale number, the total, and when. No name and no card. */
  function chargeSent(cents) {
    try { root.sessionStorage.setItem(STARTED, JSON.stringify({ key: saleKey, cents: cents, at: Date.now() })); } catch (err) { /* private window */ }
  }
  function chargeSettled(key) {
    try { if (JSON.parse(root.sessionStorage.getItem(STARTED) || '{}').key === key) root.sessionStorage.removeItem(STARTED); } catch (err) { /* private window */ }
  }

  function readEarlier(ctx) {
    if (earlierRead || !ctx.live || !ctx.api) return;
    earlierRead = true;
    var was = null;
    try { was = JSON.parse(root.sessionStorage.getItem(STARTED) || 'null'); } catch (err) { /* private window */ }
    if (!was || !was.key || was.key === saleKey || !(Date.now() - was.at < 864e5)) return;
    earlier = { key: String(was.key), cents: Number(was.cents) || 0, at: Number(was.at), state: '', said: '' };
    askEarlier(ctx);
  }

  /** Ask what became of it until there is an answer. This only reads, so it never charges. */
  function askEarlier(ctx) {
    var mine = earlier;
    var tell = function (state, said) { mine.state = state; mine.said = said; if (saleNote === STILL_ASKING) saleNote = saleAsk = ''; chargeSettled(mine.key); loadOpenSales(ctx); if (ctx.render) ctx.render(); };
    ctx.api('/v1/pos/charge?saleKey=' + encodeURIComponent(mine.key)).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      if (earlier !== mine) return null;
      var body = (res.ok && res.body) || {};
      var past = Date.now() - mine.at;
      var amount = ctx.money(body.totalCents || mine.cents);
      if (body.state === 'paid') return finishEarlier(ctx, mine, amount, tell);
      if (body.state === 'declined') return tell('done', 'The card was not charged for the sale you started before this page was loaded again. You can ring it up now.');
      // It may still be on its way to the server, so this is believed only after a while.
      if (body.state === 'none' && past > 20000) return tell('done', 'The sale you started before this page was loaded again was never charged. You can ring it up now.');
      if (past > LATE) {
        return tell('look', body.invoiceNumber
          ? 'There is still no answer for the ' + amount + ' charge you started before this page was loaded again. Look for ' + body.invoiceNumber + ' in Authorize.net before you charge the same person again.'
          : 'The ' + amount + ' charge you started before this page was loaded again could not be checked. Look under Billing, Transactions before you charge the same person again.');
      }
      var wait = root.setTimeout && root.setTimeout(function () { if (earlier === mine) askEarlier(ctx); }, 2500);
      if (wait && wait.unref) wait.unref();
      return null;
    });
  }

  /** It went through, and the page that would have moved the stock is gone. */
  function finishEarlier(ctx, mine, amount, tell) {
    var said = 'The ' + amount + ' charge you started before this page was loaded again went through. Do not ring it up again.';
    return shelf(ctx, { action: 'finish', saleKey: mine.key }).then(function (stock) {
      deskState = '';
      salesChanged();
      if (stock.ok && stock.body && stock.body.done) {
        putCounts(stock.body.items || []);
        said += ' Stock is updated.' + owedNote(stock.body.queued || []);
      } else if (stock.status !== 404 && !noShelf(stock)) said += ' Its stock did not update. Open Orders and press Update stock on it.';
      tell('done', said);
    });
  }

  function earlierOpen() { return !!earlier && !earlier.state; }
  function earlierHtml(ctx) {
    if (!earlier) return '';
    if (!earlier.state) return '<p class="note" role="status">A charge of ' + ctx.esc(ctx.money(earlier.cents)) + ' was just started. Wait for the answer before you charge again.</p>';
    return '<div class="note pos-earlier" role="status"><p>' + ctx.esc(earlier.said) + '</p><button type="button" class="big" data-act="pos-earlier-close">Close</button></div>';
  }

  function clearSaleState() {
    if (saleKey) chargeSettled(saleKey);
    // This sale is over for this page, so it no longer keeps the page from a new version.
    if (saleKey && root.CrmVersion) root.CrmVersion.forget(saleKey);
    saleKey = '';
    saleBusy = false;
    saleUnsure = '';
    saleTwin = null;
    mayLeave = false;
    unclearCard = null;
    miscAgreed = '';
    offerNew = false;
    sent = null;
  }

  /** What a card charge is for. A different cart, buyer, card, school, or total is a different sale. */
  function saleOf(kind, buyerId, methodId, locationId, cents) {
    return [kind, buyerId, methodId, locationId, cents].join('|');
  }

  /** The invoice staff say they looked up when they tap this charge, or ''. */
  function checkedFor(sale) {
    return saleTwin && saleTwin.sale === sale ? saleTwin.invoice : '';
  }

  /** The sale changed, so "We checked" is no longer about it. The server asks again if it has to. */
  function dropTwin() {
    if (!saleTwin) return;
    saleTwin = null;
    saleNote = '';
  }

  /** The card this sale would go to: a saved one, or the one typed in. Null when there is none yet. */
  function payCard() {
    if (sent && waiting() && sent.payer.typed) return { id: 'new:' + sent.payer.typed.name, label: sent.payer.typed.name, methodType: 'card' };
    if (payMethod === 'new' && cardForm()) return { id: 'new:' + cardForm().name(), label: cardForm().name(), methodType: 'card' };
    return payMethod === 'card' ? chosenMethod() : null;
  }

  function chargeLabel(ctx, kind, locationId, cents) {
    var method = payCard();
    if (saleUnsure === 'charge') return 'Check this charge';
    return checkedFor(saleOf(kind, buyer.id, method.id, locationId, cents)) ? (saleTwin.paid ? 'Yes, charge ' : 'We checked. Charge ') + ctx.money(cents) + ' again'
      : 'Charge ' + ctx.money(cents) + ' to ' + methodName(method);
  }

  /** "Visa ending 1111", or "Jo’s Visa ending 1111" when the server says whose it is. Never guessed. */
  function methodName(method) {
    var owner = method.owner && method.owner.name ? String(method.owner.name).trim().split(/\s+/)[0] : '';
    return (owner ? owner + '’s ' : '') + method.label;
  }

  /** What the bar at the top says after the name. The charge button uses the same words. */
  function payingWith() {
    if (nothingDue) return 'no charge';
    var method = payCard();
    if (method) return methodName(method);
    return { cash: 'cash', check: 'a check', preview: 'no charge' }[payMethod] || '';
  }

  /** While a new card is typed its name changes in place, so the bar and the button follow without a new draw. */
  function withCardName(ctx, text) {
    var html = ctx.esc(text);
    if (payMethod !== 'new' || !cardForm()) return html;
    var words = ctx.esc(cardForm().name());
    return '<span>' + html.split(words).join('<span data-pc-name>' + words + '</span>') + '</span>';
  }

  /** The name of whoever pays, or '' while nobody is chosen. */
  function whoName(ctx) {
    if (sent && waiting()) return sent.payer.name;
    var row = buyerRow(ctx);
    return row ? fullName(row) : buyer.kind === 'guest' ? (due && due.who) || 'Walk-in' : buyer.kind === 'member' ? 'Student' : '';
  }

  /** Who is paying, and with what. Always the first thing on the register, and at the top of the open cart sheet. */
  function whoLine(ctx) {
    var esc = ctx.esc;
    var stop = saleBusy ? ' disabled' : '';
    var name = whoName(ctx);
    var walkIn = '<button type="button" class="big" data-act="pos-guest"' + stop + '>Walk-in</button>';
    var bar = name
      ? '<div class="pos-who"><p>Paying: <strong>' + esc(name) + '</strong>' + (payingWith() ? ', ' + withCardName(ctx, payingWith()) : '') + '</p>' +
        (locked() ? '' : '<div class="pos-who-acts"><button type="button" class="big" data-act="pos-find"' + stop + '>' + (finding ? 'Close' : 'Change') + '</button></div>') + '</div>'
      : '<div class="pos-who is-empty"><p><strong>No one chosen</strong></p>' +
        '<div class="pos-who-acts"><button type="button" class="big' + (finding ? '' : ' primary') + '" data-act="pos-find"' + stop + '>' + (finding ? 'Close' : 'Find student') + '</button>' + (finding ? '' : walkIn) + '</div></div>';
    return bar;
  }

  function whoBar(ctx) { return whoLine(ctx) + (cartOpen ? '' : finderHtml(ctx)); }

  function finderHtml(ctx) {
    if (!finding || locked()) return '';
    var esc = ctx.esc;
    var walkIn = '<button type="button" class="big" data-act="pos-guest">Walk-in</button>';
    var query = memberQuery.trim().toLowerCase();
    // The desk asks the server too: a parent, a phone number, and a student the loaded list does not have yet.
    var found = !query ? { rows: [] } : ctx.findPeople ? ctx.findPeople(query) : { rows: people(ctx).filter(function (person) {
      return ((person.first || '') + ' ' + (person.last || '')).toLowerCase().indexOf(query) >= 0;
    }) };
    var matches = found.rows.slice(0, FIND_ROWS);
    var note = !query ? '' : found.state === 'error' ? 'The search did not load, so some students may be missing. Type again to retry.'
      : matches.length ? (found.more || found.rows.length > FIND_ROWS ? 'More students match. Type more of the name.' : '')
      : found.state === 'loading' ? 'Looking…' : 'No student matches.' + (ctx.findPeople ? ' Try the last name, a parent’s name, or a phone number.' : '');
    return '<div class="pos-find card"><label>Student name<input id="pos-member-q" value="' + esc(memberQuery) + '" placeholder="' + (ctx.findPeople && ctx.live ? 'Name, parent or phone number' : 'Start typing a name') + '" autocomplete="off"></label>' +
      '<div class="pos-find-rows">' + matches.map(function (person) {
        return '<button type="button" class="pos-saved-row" data-act="pos-member" data-id="' + esc(person.id) + '"><strong>' + esc(fullName(person)) + '</strong>' +
          (person.about || person.school ? '<span class="meta">' + esc(person.about || schoolName(person.school)) + '</span>' : '') + '</button>';
      }).join('') + (note ? '<p class="meta" role="status">' + esc(note) + '</p>' : '') + '</div>' +
      (buyer.kind === 'guest' ? '' : '<div class="event-actions">' + walkIn + '</div>') + '</div>';
  }

  /** The ways this buyer can pay. */
  function payChoices(ctx) {
    var out = [];
    if (buyer.kind === 'member') out.push(['card', 'Card on file']);
    if (newCardOn(ctx)) out.push(['new', 'New card']);
    if (ctx.mayCash !== false) out.push(['cash', 'Cash'], ['check', 'Check']);
    // With discount rules on, a free item needs a discount, and the sale goes on record.
    if (!ruled) out.push(['preview', 'No charge']);
    return out;
  }

  function payPicker(ctx) {
    if (buyer.kind === 'none' || nothingDue || locked()) return '';
    var choices = payChoices(ctx);
    var cardless = ctx.live && !choices.some(function (row) { return row[0] !== 'preview'; });
    return '<div class="chips pos-ways" role="group" aria-label="Payment">' + choices.map(function (row) {
      var on = payMethod === row[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-pay" data-id="' + row[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + ctx.esc(row[1]) + '</button>';
    }).join('') + '</div>' + (cardless ? '<p class="note">A walk-in cannot pay by card at this school yet. Ask an owner to take the payment.</p>' : '');
  }

  /** The form for a card that is not saved. Kept for the family only when staff tick the box, at the student's own school. */
  function newCardHtml(ctx) {
    if (payMethod !== 'new' || nothingDue || locked() || !newCardOn(ctx)) return '';
    var row = buyerRow(ctx);
    return cardForm().html(ctx, {
      school: sellingSchool(ctx), busy: saleBusy, walkIn: buyer.kind === 'guest', name: (due && due.who) || '',
      offerSave: !!(row && shopTax.newCard.canSave && row.school === sellingSchool(ctx)),
    });
  }

  /** Before cash or a check is taken from a buyer whose card may already have paid. */
  function unclearCardHtml(ctx) {
    if (!unclearCard || (payMethod !== 'cash' && payMethod !== 'check') || unclearCard.buyerId !== buyer.id) return '';
    if (unclearCard.paid) return '<p class="note" role="alert">This buyer’s card was already charged this amount. Take ' + (payMethod === 'cash' ? 'cash' : 'a check') + ' only for a second sale.</p>';
    return '<p class="note" role="alert">This buyer’s card may already have been charged. Look for ' + ctx.esc(unclearCard.invoice) + ' in Authorize.net before you take ' + (payMethod === 'cash' ? 'cash' : 'a check') + '.</p>';
  }

  var shopTax = null;

  function clearSaved() {
    saved = null;
    savedId = '';
  }

  /**
   * The member who pays. A student only the search found is not in the loaded list, so the page is asked once
   * (`ctx.person`) and the answer stays with the sale: the next search may not have them.
   */
  function buyerRow(ctx) {
    if (buyer.kind !== 'member') return null;
    var row = people(ctx).filter(function (one) { return one.id === buyer.id; })[0];
    if (!row && !buyer.row && ctx && ctx.person) buyer.row = ctx.person(buyer.id) || null;
    return row || buyer.row || null;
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

  /** Who pays and how, read once at the tap. Nothing tapped while the sale runs can change it. */
  function currentPayer(ctx) {
    return { method: payMethod, member: buyerRow(ctx), name: buyerLabel(ctx), typed: null, saved: chosenMethod(), promo: String(promoCode).trim().toUpperCase() };
  }

  /** Read the buyer's saved methods once per buyer and school. */
  function loadSaved(ctx, locationId) {
    var row = buyerRow(ctx);
    if (!ctx.live || !ctx.api || (payMethod !== 'card' && payPicked) || !row || !isUuid(row.id) || !locationId) return;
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
      // Sent only where an owner turned it on. A CRM from before this says nothing, and the choice is not shown.
      shopTax.newCard = (res && res.ok && res.body && res.body.newCard && res.body.newCard.on === true && res.body.newCard) || null;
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

  function taxLabel(rateMilli) {
    return 'Sales tax (' + Number(((rateMilli == null ? shopTax.rateMilli : rateMilli) / 1000).toFixed(3)) + '%)';
  }

  function cashPicker(ctx) {
    var row = buyerRow(ctx);
    if (!cashPayers || !row || cashPayers.memberId !== row.id || (payMethod !== 'cash' && payMethod !== 'check')) return '';
    return '<p class="meta">Who paid?</p><div class="chips" role="group" aria-label="Who paid?">' + cashPayers.choices.concat([{ guardianId: 'unknown', name: 'I do not know' }]).map(function (person) {
      var on = person.guardianId === cashPayers.picked;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-payer" data-id="' + ctx.esc(person.guardianId) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + ctx.esc(person.name) + '</button>';
    }).join('') + '</div>';
  }

  function savedPicker(ctx) {
    var esc = ctx.esc;
    if (!ctx.live || payMethod !== 'card' || nothingDue || locked()) return '';
    var row = buyerRow(ctx);
    var school = sellingSchool(ctx);
    if (!row) return '';
    if (!school) return '<p class="note">Choose the school making the sale to see saved cards.</p>';
    if (!saved || saved.state === 'loading') return '<p class="meta" role="status">Loading saved payment methods.</p>';
    if (saved.state === 'error') return '<p class="note">Saved payment methods did not load. <button type="button" class="textbtn" data-act="pos-saved-retry">Try again</button></p>';
    if (!saved.methods.length) {
      return '<p class="note">' + esc(row.first) + ' has no saved payment method at ' + esc(schoolName(school)) + (newCardOn(ctx) ? '. Tap New card to type one in' : '. Add one on their profile') + (ctx.mayCash === false ? ', or ask an owner to take cash or a check' : ', or choose another way to pay') + '.</p>';
    }
    return '<div class="pos-saved" role="radiogroup" aria-label="Charge to">' + saved.methods.map(function (method) {
      var gone = expiredMethod(method);
      var on = method.id === savedId;
      var exp = method.expMonth && method.expYear ? 'Expires ' + String(method.expMonth).padStart(2, '0') + '/' + String(method.expYear).slice(-2) : '';
      var detail = [gone ? 'Expired' : exp, method.isDefault ? 'Default' : ''].filter(Boolean).join(' · ');
      if (method.owner) detail = [method.owner.name + '’s', detail].filter(Boolean).join(' · ');
      return '<button type="button" role="radio" class="pos-saved-row' + (on ? ' on' : '') + '" data-act="pos-saved" data-id="' + esc(method.id) + '" aria-checked="' + (on ? 'true' : 'false') + '"' + (gone ? ' disabled' : '') + '>' +
        '<strong>' + esc(method.label) + '</strong>' + (detail ? '<span class="meta">' + esc(detail) + '</span>' : '') + '</button>';
    }).join('') + '</div>' + (savedId ? '' : '<p class="note">Choose which one to charge.</p>');
  }

  function cartLines() {
    return cart.map(function (line) {
      // A custom uniform or belt is not in the catalog. It is one piece, made to order.
      if (line.made) {
        return { itemId: line.itemId, name: line.made.name, sku: line.itemId, variant: line.made.variant, qty: 1, priceCents: line.made.priceCents, category: 'Uniforms', made: line.made };
      }
      var item = findItem(line.itemId);
      return {
        itemId: line.itemId,
        name: item ? item.name : 'Item',
        sku: item ? item.sku : '',
        variant: line.variant || '',
        qty: line.qty,
        priceCents: item ? item.priceCents : 0,
        category: item ? item.category : 'Apparel',
        // A row that was hidden or removed has no price to charge.
        gone: !item || item.active === false,
      };
    });
  }

  function currentQuote(locationId) {
    return quoteCart(cartLines(), promoFor(locationId).promo);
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

  function stockBadge(status) {
    if (status === 'out') return '<span class="badge out">Out</span>';
    if (status === 'low') return '<span class="badge low">Low</span>';
    if (status === 'in') return '<span class="badge in">In</span>';
    return '';
  }

  function checkoutLabel(ctx, locationId, cents) {
    if (saleBusy) return 'Working…';
    if (!ctx.live) return 'Complete sale';
    if (cents && buyer.kind === 'none') return 'Choose who is paying';
    if (cents && !payMethod) return 'Choose how they pay';
    if (!cents || payMethod === 'preview') return ruled ? 'Finish. Nothing to pay.' : 'Finish with no charge';
    if (payMethod === 'cash' || payMethod === 'check') return 'Record ' + ctx.money(cents) + ' ' + payMethod;
    return payCard() ? chargeLabel(ctx, 'item', locationId, cents) : 'Choose a card for ' + ctx.money(cents);
  }

  function cardText(card) {
    return [card.name, card.category].concat(card.rows.map(function (item) {
      return item.name + ' ' + item.sku + ' ' + variantSummary(item);
    })).join(' ').toLowerCase();
  }

  /** What this school can sell of these rows, in words. */
  function hereText(rows, schoolId) {
    if (!schoolId) return '';
    var counts = rows.map(function (item) { return onHand(item, schoolId); }).filter(function (qty) { return qty != null; });
    if (!counts.length) return 'Not counted';
    var total = counts.reduce(function (sum, qty) { return sum + qty; }, 0);
    var atSchool = rows.some(function (item) { return locQty(item, schoolId) != null; });
    return (atSchool || !total ? total + ' at this school' : total + ' not assigned to a school yet') +
      (rows.length === 1 && (rows[0].variants || []).length > 1 ? ', all sizes together' : '');
  }

  function pieces() { return cart.reduce(function (sum, line) { return sum + line.qty; }, 0); }

  /** "2 items" */
  function piecesText() { return pieces() + (pieces() === 1 ? ' item' : ' items'); }

  /** A student pays with a saved card unless staff pick something else. Cash is never picked by itself. */
  function settlePay(ctx) {
    // Cash and checks are for an owner. The server says who may.
    if (ctx && ctx.mayCash === false && (payMethod === 'cash' || payMethod === 'check')) { payMethod = ''; payPicked = false; }
    if (payMethod === 'new' && !newCardOn(ctx) && !waiting()) { payMethod = ''; payPicked = false; }
    if (payMethod === 'preview' && ruled && !waiting()) { payMethod = ''; payPicked = false; }
    if (!payMethod && buyer.kind === 'member') payMethod = 'card';
    if (payPicked || buyer.kind === 'none' || waiting() || !newCardOn(ctx)) return;
    // Nothing saved that can be charged, so the next card is a new one.
    var none = buyer.kind === 'guest' || (saved && saved.state === 'ready' && !saved.methods.some(function (method) { return !expiredMethod(method); }));
    if (none) payMethod = 'new';
  }

  /** Asked before anything else, so the next person never adds to somebody else's cart. */
  function resumeHtml(ctx, schoolId) {
    var esc = ctx.esc;
    var row = buyerRow(ctx);
    var quote = currentQuote(schoolId);
    return '<section class="card pos-resume" aria-label="Unfinished sale"><h2>' +
      esc(row ? 'Continue the sale for ' + row.first + '?' : buyer.kind === 'guest' ? 'Continue the sale for the walk-in?' : 'Continue the sale you started?') + '</h2>' +
      '<p>' + esc(piecesText() + ' in the cart: ' + cartLines().map(function (line) { return line.name + (line.variant ? ', ' + line.variant : '') + (line.qty > 1 ? ' × ' + line.qty : ''); }).join('; ') + '. ' + ctx.money(quote.totalCents) + (ruled && (promoApplied || cart.some(function (line) { return line.discount; })) ? ' before discounts and tax.' : ' before tax.')) + '</p>' +
      (saleNote ? '<p class="note">' + esc(saleNote) + '</p>' : '') +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-resume">Continue this sale</button>' +
      '<button type="button" class="big" data-act="pos-new-sale">Start a new sale</button></div></section>';
  }

  /** An item with none left is sold only when staff say so. It then goes on Orders to be ordered. */
  function noneLeftHtml(ctx, card, option, schoolId) {
    var esc = ctx.esc;
    return '<div class="pos-none"><p>None left' + (option.variant ? ' in ' + esc(option.label) : '') + ' at ' + esc(schoolName(schoolId)) + '. You can sell it now and order one for them.</p>' +
      '<button type="button" class="big" data-act="pos-add" data-id="' + esc(card.id) + '" data-key="' + esc(option.key) + '" data-order="1">Sell it and order one</button></div>';
  }

  /** One item. No sizes: one tap adds it. With sizes: the tap opens them, each with what is left. */
  function itemTile(ctx, card, schoolId) {
    var esc = ctx.esc;
    var many = card.options.length > 1;
    var only = many ? null : card.options[0];
    var empty = only && left(findItem(only.itemId), schoolId) === 0;
    var open = sizesFor === card.id;
    var inCart = cart.reduce(function (sum, line) { return sum + (card.options.some(function (option) { return option.itemId === line.itemId && option.variant === line.variant; }) ? line.qty : 0); }, 0);
    var html = '<article class="card pos-item' + (open ? ' open' : '') + '">' +
      '<button type="button" class="pos-item-main" data-act="' + (many || empty ? 'pos-sizes' : 'pos-add') + '" data-id="' + esc(card.id) + '"' + (many || empty ? ' aria-expanded="' + (open ? 'true' : 'false') + '"' : '') + '>' +
      thumbHtml(only && only.photoUrl ? only : card, esc) +
      '<span class="pos-item-words"><strong>' + esc(card.name) + '</strong><span class="pos-item-price">' + esc(priceText(ctx.money, card)) + '</span>' +
      '<span class="meta">' + esc([only && only.variant ? only.label : '', hereText(card.rows, schoolId)].filter(Boolean).join(' · ')) + '</span></span>' +
      (inCart ? '<span class="pos-item-in" aria-label="' + inCart + ' in the cart">' + inCart + '</span>' : '') + '</button>';
    if (!open) return html + '</article>';
    if (!many) return html + (empty ? noneLeftHtml(ctx, card, only, schoolId) : '') + '</article>';
    var asked = card.options.filter(function (option) { return option.key === noneLeft; })[0];
    // Over the sizes, so a phone shows it without scrolling.
    return html + (asked && left(findItem(asked.itemId), schoolId) === 0 ? noneLeftHtml(ctx, card, asked, schoolId) : '') + '<div class="pos-sizes" role="group" aria-label="Sizes of ' + esc(card.name) + '">' + card.options.map(function (option) {
      var item = findItem(option.itemId);
      // A row that holds several sizes has one count for all of them, so it says nothing about one size unless it is 0.
      var have = left(item, schoolId);
      if (have && (item.variants || []).length > 1) have = null;
      return '<button type="button" class="pos-size' + (have === 0 ? ' none' : '') + '" data-act="pos-add" data-id="' + esc(card.id) + '" data-key="' + esc(option.key) + '" aria-label="' + esc(option.label + (have == null ? '' : have ? ', ' + have + ' left' : ', none left')) + '">' +
        '<strong>' + esc(option.label) + '</strong>' + (have == null ? '' : '<span>' + have + '</span>') + (card.minPriceCents === card.maxPriceCents ? '' : '<span class="pos-size-price">' + esc(ctx.money(option.priceCents)) + '</span>') + '</button>';
    }).join('') + '</div></article>';
  }

  function justAdded() { return addedAt && Date.now() - addedAt < 2500 ? '<span class="pos-added" role="status">Added</span>' : ''; }

  function noteHtml(ctx) {
    return saleNote ? '<p class="' + (receipt ? 'meta' : 'note') + ' pos-sale-note" role="status">' + ctx.esc(saleNote) + '</p>' +
      (offerNew && payMethod === 'card' && newCardOn(ctx) ? '<button type="button" class="big" data-act="pos-pay" data-id="new">Use a different card</button>' : '') : '';
  }

  /** The charge button. When this card already paid the same amount, the big one is the one that charges nothing, in the place that was just tapped. */
  function payButton(ctx, act, label) {
    var off = saleBusy ? ' disabled' : '';
    var again = !saleBusy && saleTwin && saleTwin.paid && label.indexOf('Yes, ') === 0;
    return '<button type="button" class="big' + (again ? '' : ' primary') + '" data-act="' + act + '"' + off + '>' + withCardName(ctx, label) + '</button>' +
      (again ? '<button type="button" class="big primary" data-act="pos-same-sale">No, it is the same sale</button>' : '');
  }

  /** The cart: a column that stays in view on a wide screen, a sheet on a phone or an iPad held upright. */
  function cartPanel(ctx, sale) {
    var esc = ctx.esc;
    var money = ctx.money;
    var schoolId = sale.schoolId;
    var lines = sale.lines;
    var schools = schoolRows();
    var started = lines.length || miscOpen || receipt || buyer.kind !== 'none';
    var stuck = locked();
    var hook = sale.hook || null;
    var priced = sale.priced || null;
    // The server's price for a cart with a discount is not there yet, so nothing can be charged.
    var hold = !!sale.disc && !priced && !stuck;
    function row(label, text) { return '<div class="split"><span>' + esc(label) + '</span><strong>' + esc(text) + '</strong></div>'; }
    var selling = schools.length > 1 && !stuck
      ? '<p class="meta">Selling at</p><div class="chips pos-schools">' + schools.map(function (row) {
        var on = row[0] === schoolId;
        return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-school" data-id="' + esc(row[0]) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(row[1]) + '</button>';
      }).join('') + '</div>' : '<p class="meta">Selling at ' + esc(schoolName(schoolId)) + '</p>';
    var body;
    // With discount rules on, a cart with items has a part that scrolls and a foot that stays: the totals and
    // the charge button. Nothing covers a line. While the switch is off the cart is the one from before.
    var foot = '';
    var fit = false;
    if (miscOpen) {
      body = (due ? '' : selling) + payPicker(ctx) + savedPicker(ctx) + newCardHtml(ctx) + unclearCardHtml(ctx) + miscForm(ctx) +
        (stuck ? '' : '<button type="button" class="big" data-act="pos-misc">' + (due ? 'Cancel this payment' : lines.length ? 'Back to the cart' : 'Cancel') + '</button>');
    } else if (!lines.length) {
      body = receipt ? renderReceipt(ctx, receipt) + '<button type="button" class="big primary" data-act="pos-new-sale">New sale</button>'
        : noteHtml(ctx) + selling + '<p class="empty-state"><strong>Cart is empty.</strong> Tap an item to add it.</p>';
    } else {
      fit = !!hook;
      if (fit && schools.length > 1 && !stuck) selling = selling.replace('<p class="meta">Selling at</p>', '<p class="meta">Selling at <strong>' + esc(schoolName(schoolId)) + '</strong></p>');
      var items = selling + lines.map(function (line, index) {
        var owed = sale.short.filter(function (row) { return row.itemId === line.itemId && row.variant === line.variant; })[0];
        return '<div class="pos-line"><div><strong>' + esc(line.name) + '</strong><div class="meta">' + esc((line.variant ? line.variant + ' · ' : '') + '×' + line.qty) + '</div>' +
          (line.gone ? '<div class="note">No longer in the shop. Remove it to go on.</div>' : owed ? '<div class="meta">' + owed.qty + ' not here. It goes on Orders to be ordered.</div>' : '') +
          (line.made ? '<div class="meta">Made to order, so it goes on Orders. It cannot be returned.</div>' + madeHtml(line.made.details, esc) : '') +
          (hook ? hook.lineHtml(ctx, sale.shop, index) : '') + '</div>' +
          '<div>' + esc(money(line.priceCents * line.qty)) + '</div>' +
          (stuck ? '' : '<button type="button" class="textbtn" data-act="pos-remove" data-index="' + index + '" aria-label="Remove ' + esc(line.name + (line.variant ? ', ' + line.variant : '')) + '">Remove</button>') + '</div>';
      }).join('') +
        (hook ? hook.codeHtml(ctx, sale.shop) : stuck ? '' : '<label>Promo code<input id="pos-promo" value="' + esc(promoCode) + '" placeholder="' + (ctx.live ? 'Optional' : 'TEAM10') + '" autocomplete="off"></label>') +
        (sale.promoProblem ? '<p class="note" role="status">' + esc(sale.promoProblem) + ' No discount is applied.</p>' : '');
      var totals = (sale.disc ? hook.waitHtml(ctx, sale.disc) + (priced ? row('Subtotal', money(priced.subtotalCents)) + (priced.discountCents ? row('Discounts', '−' + money(priced.discountCents)) : '') : '')
          : sale.quote.discountCents ? '<div class="split"><span>Promo</span><strong>−' + esc(money(sale.quote.discountCents)) + '</strong></div>' : '') +
        (sale.tax ? '<div class="split"><span>' + esc(taxLabel(priced ? priced.taxRateMilli : null)) + '</span><strong>' + esc(money(sale.tax)) + '</strong></div>' : '') +
        (sale.total == null ? '' : '<div class="pos-total"><span>Total</span><strong>' + esc(money(sale.total)) + '</strong></div>');
      var ways = payPicker(ctx) + cashPicker(ctx) + savedPicker(ctx) + newCardHtml(ctx) + unclearCardHtml(ctx);
      var button = noteHtml(ctx) +
        // Why the button is off is said in the note above it. The label only names the next step when there is one.
        (hold ? '<button type="button" class="big primary" disabled>' + (sale.disc.state === 'loading' ? 'Working out the price…' : sale.disc.lost ? 'Price did not load. Tap Try again.' : 'Cannot charge yet') + '</button>'
          : payButton(ctx, 'pos-checkout', checkoutLabel(ctx, schoolId, sale.total)));
      body = items + (fit ? ways : totals + ways + button);
      if (fit) foot = totals + button;
    }
    var again = saleUnsure ? '<button type="button" class="big" data-act="pos-new-sale"' + (saleBusy ? ' disabled' : '') + '>Start a new sale' + (mayLeave ? ' anyway' : '') + '</button>' : '';
    // A sale that comes to $0.00 charges nothing, so it does not read like one that charges a card.
    var freeSale = ruled && nothingDue && !!ctx.live;
    var print = lines.length || miscOpen ? '<p class="meta">' + (ctx.live
      ? (freeSale ? 'Nothing is charged. This free sale goes on record with its discount.'
        : 'A card is charged right away. ' + (ctx.mayCash === false ? 'Only an owner can take cash or a check. ' : 'Cash and checks are recorded as income. ') + (ruled ? 'A free item needs a discount, and it goes on record.' : 'No charge only updates stock.'))
      : 'Nothing here charges a card. This is a practice register.') + '</p>' : '';
    // The line of a free sale stays under its button, where it is read before the tap. The longer one scrolls with the cart.
    var under = fit && freeSale;
    var who = (receipt && !lines.length ? '' : '<div class="pos-who-in">' + whoLine(ctx) + '</div>');
    var finder = cartOpen ? finderHtml(ctx) : '';
    return '<div class="pos-side' + (cartOpen ? ' open' : '') + '"><button type="button" class="pos-scrim" data-act="pos-cart-close" aria-label="Close the cart"></button>' +
      '<div class="card pos-cart' + (fit ? ' sdc-fit' : '') + '" id="pos-cart"><div class="pos-cart-head"><h2>' + (due ? 'Payment' : miscOpen ? 'Other charge' : receipt && !lines.length ? 'Done' : 'Cart') + '</h2>' + (receipt && !lines.length ? '' : '<span class="pos-cart-for">' + esc(whoName(ctx)) + '</span>') + justAdded() +
      (started && !waiting() && !(receipt && !lines.length) ? '<button type="button" class="textbtn" data-act="pos-new-sale">New sale</button>' : '') +
      '<button type="button" class="textbtn pos-cart-close" data-act="pos-cart-close">Close</button></div>' +
      (fit ? who + '<div class="sdc-scroll" id="pos-cart-scroll">' + finder + body + (under ? '' : print) + '</div><div class="sdc-foot">' + foot + again + (under ? print : '') + '</div>'
        : who + finder + body + again + print) + '</div></div>';
  }

  /** Phone and iPad upright: the total is always at the bottom once there is something to pay. */
  function cartBar(ctx, sale) {
    if (!sale.lines.length && !miscOpen) return '';
    var text = miscOpen ? (due ? due.title : 'Other charge') : piecesText() + (sale.total == null ? '' : ', ' + ctx.money(sale.total));
    return '<div class="pos-bar"><p><strong>' + ctx.esc(text) + '</strong>' + justAdded() + '</p><button type="button" class="big primary" data-act="pos-cart-open">Review</button></div>';
  }

  /** Every choice of a custom item, to read back to the family before they pay. */
  function madeHtml(details, esc) {
    return '<ul class="sc-made">' + (details || []).map(function (row) { return '<li>' + esc(row.label) + ': <b>' + esc(row.value) + '</b></li>'; }).join('') + '</ul>';
  }

  /** The custom price list, asked for once per sign-in. Nothing about it shows while the switch is off. */
  function customList(ctx) {
    if (!ctx.live || !ctx.api || !root.CrmShopCustom) return null;
    var key = typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    if (customKey !== key) {
      customKey = key;
      custom = null;
      ctx.api('/v1/pro-shop/custom').then(function (res) {
        custom = res && res.ok && res.body && res.body.on ? res.body : null;
        if (custom && ctx.render) ctx.render();
      });
    }
    return custom;
  }

  function openCustom(ctx) {
    var schoolId = sellingSchool(ctx);
    if (!schoolId) { toast(ctx, 'bad', 'Choose the school making the sale first.'); return; }
    root.CrmShopCustom.open('desk', {
      desk: true, parts: custom.parts, wait: custom.wait, noReturns: custom.noReturns, product: 'uniform', locationId: schoolId,
      send: function (path, options) { return ctx.api(path, options).then(function (res) { return res && !res.offline && res.status ? { status: res.status, body: res.body || {} } : null; }); },
      add: function (item) {
        // The free uniform this student is owed, when the form was opened from that chip.
        var owed = root.CrmShopDiscountCart ? root.CrmShopDiscountCart.takePending() : null;
        // resetSale() closes the form, so an answer for a sale that ended is not put in the next one.
        if (!root.CrmShopCustom.isOpen('desk') || locked() || saleBusy) { toast(ctx, 'bad', 'The sale changed. The custom item was not added.'); return; }
        root.CrmShopCustom.drop('desk');
        if (receipt) { receipt = null; saleNote = ''; }
        dropTwin();
        cart.push(owed && ruled ? { itemId: item.id, variant: item.variant, qty: 1, made: item, discount: owed } : { itemId: item.id, variant: item.variant, qty: 1, made: item });
        addedAt = Date.now();
        if (ctx.render) ctx.render();
      },
      close: function () { if (root.CrmShopDiscountCart) root.CrmShopDiscountCart.dropPending(); if (ctx.render) ctx.render(); },
    });
  }

  /** The Go Ninja side of the CRM. Custom items and suggestions by belt are for LVLUP. */
  function ninjaSide() { return !!root.CrmSide && !root.CrmSide.holds('waunakee'); }

  function customPricesHtml(ctx) {
    if (ninjaSide()) return '';
    var on = customList(ctx);
    if (!on || !on.mayPrice) return '';
    if (!root.CrmShopCustom.isOpen('prices')) {
      root.CrmShopCustom.prices('prices', {
        list: on.list, send: ctx.api, toast: function (kind, text) { toast(ctx, kind, text); },
        saved: function (body) { custom = Object.assign({}, custom, { parts: body.parts, list: body.list }); },
      });
    }
    return '<details class="card sc-owner"' + (pricesOpen ? ' open' : '') + '><summary data-act="pos-custom-prices">Custom uniform and belt prices</summary><div data-shop-custom="prices"></div></details>';
  }

  /** What the family page suggests by belt. Staff keep the list. */
  function picksHtml(ctx) {
    if (ninjaSide() || !ctx.live || !ctx.api || !root.CrmShopPicks || !root.CrmShopCustom) return '';
    var key = typeof ctx.token === 'function' ? String(ctx.token() || '') : '';
    if (picksKey !== key) {
      picksKey = key;
      picksOn = false;
      ctx.api('/v1/pro-shop/picks').then(function (res) {
        picksOn = !!(res && res.ok && res.body && res.body.on);
        if (!picksOn) return;
        root.CrmShopCustom.keep('picks', root.CrmShopPicks.desk({ data: res.body, send: ctx.api, toast: function (kind, text) { toast(ctx, kind, text); } }));
        if (ctx.render) ctx.render();
      });
    }
    return picksOn ? '<details class="card sc-owner"' + (picksOpen ? ' open' : '') + '><summary data-act="pos-picks">Suggestions by belt</summary><div data-shop-custom="picks"></div></details>' : '';
  }

  function registerPage(ctx) {
    var esc = ctx.esc;
    var schoolId = sellingSchool(ctx);
    var hook = rules(ctx);
    if (askResume && cart.length && !waiting()) return resumeHtml(ctx, schoolId);
    askResume = false;
    loadTax(ctx, schoolId);
    settlePay(ctx);
    loadSaved(ctx, schoolId);
    loadAppOwed(ctx);
    if (askOpen) { askOpen = false; loadOpenSales(ctx); askSoon(ctx); }
    readEarlier(ctx);
    if (receipt || saleNote) answerSeen = true;
    var q = productQuery.trim().toLowerCase();
    var found = cards(books().filter(function (item) { return item.active !== false; }), schoolId).filter(function (card) {
      return !q || cardText(card).indexOf(q) >= 0;
    });
    var grid = found.length ? found.slice(0, shown).map(function (card) { return itemTile(ctx, card, schoolId); }).join('') : (liveDeskNow() && !books().length
      ? '<p class="empty-state"><strong>' + esc(liveShopState === 'loading' ? 'Loading the Pro Shop…' : liveShopState === 'error' ? 'The Pro Shop items did not load.' : 'No Pro Shop items yet.') + '</strong></p>'
      : '<p class="empty-state"><strong>No item matches that.</strong> Try a shorter name, or use Other charge.</p>');
    var lines = cartLines();
    var quote = currentQuote(schoolId);
    var tax = ctx.live && payMethod !== 'preview' ? taxOn(quote.totalCents) : 0;
    var sale = {
      schoolId: schoolId, lines: lines, quote: quote, tax: tax, total: quote.totalCents + tax, promoProblem: promoFor(schoolId).problem,
      short: schoolId ? planSale(books(), schoolId, lines).short : [],
    };
    if (hook) {
      // A cart with a discount or a code shows the server's lines and total. Any other cart is added up here, as before.
      sale.hook = hook;
      sale.shop = discountShop(ctx);
      sale.disc = lines.length ? hook.price(ctx, sale.shop) : null;
      sale.priced = sale.disc && sale.disc.state === 'ready' ? sale.disc.body : null;
      if (sale.priced) sale.quote = { subtotalCents: sale.priced.subtotalCents, discountCents: sale.priced.discountCents, totalCents: sale.priced.priceCents, charged: false };
      if (sale.disc) { sale.tax = sale.priced ? sale.priced.taxCents : 0; sale.total = sale.priced ? sale.priced.totalCents : null; }
    }
    nothingDue = lines.length > 0 && !miscOpen && sale.total === 0;
    var mayMake = String(schoolId || '').indexOf('goninja') !== 0 && !!customList(ctx);
    var making = mayMake && root.CrmShopCustom.isOpen('desk') && !locked();
    var bar = making ? '' : cartBar(ctx, sale); // The form has its own button at the bottom of a phone.
    keepSheetPlace();
    return '<section class="pos-register' + (bar ? ' has-bar' : '') + '" aria-label="Register">' +
      '<div class="pos-floor"><div class="pos-shelf">' + whoBar(ctx) + appOwedHtml(ctx) + (hook && !miscOpen ? hook.owedHtml(ctx, sale.shop) : '') +
      (locked() ? '<p class="note" role="status">' + (saleUnsure === 'free' ? 'The free sale has no answer yet, so nothing can be added or changed. Tap Finish again, or start a new sale.'
        : 'The last payment has no answer yet, so nothing can be added or changed. Check it, or start a new sale.') + '</p>' : earlierHtml(ctx) + openHereHtml(ctx, schoolId)) +
      '<div class="pos-wares"' + (locked() ? ' inert' : '') + '><div class="pos-tools"' + (making ? ' hidden' : '') + '><label>Search items<input id="pos-q" value="' + esc(productQuery) + '" placeholder="' + (root.CrmSide && root.CrmSide.now() === 'goninja' ? 'Shirt or size' : 'Shirt, belt, or size') + '" autocomplete="off"></label>' +
      (miscOpen || locked() ? '' : '<button type="button" class="big" data-act="pos-misc">Other charge</button>') + '</div>' +
      (making ? '<div data-shop-custom="desk"></div>' : (mayMake ? '<button type="button" class="big sc-desk-door" data-act="pos-custom">Custom uniform or belt</button>' : '') +
        '<div class="pos-items">' + grid + '</div>' + moreButton(found.length)) + '</div></div>' + cartPanel(ctx, sale) + '</div>' + bar + (hook ? hook.sheetHtml(ctx, sale.shop) : '') + '</section>';
  }

  /** staff.js draws the whole page again on every tap. The cart stays where it was scrolled. */
  function keepSheetPlace() {
    if (typeof document === 'undefined' || (receipt && !cart.length)) return;
    // With discount rules on, the part of the cart that scrolls is its own box. Otherwise the cart itself scrolls.
    var scroller = function () { return (ruled && document.getElementById('pos-cart-scroll')) || document.getElementById('pos-cart'); };
    var before = scroller();
    var y = before ? before.scrollTop : 0;
    var show = noteNew;
    noteNew = false;
    if (!y && !show) return;
    Promise.resolve().then(function () {
      var after = document.getElementById('pos-cart');
      var box = scroller();
      if (box && y) box.scrollTop = y;
      var note = show && after && after.querySelector('.pos-sale-note');
      // A card box that needs fixing has the cursor, and it is already in view.
      if (note && cardForm() && !after.contains(document.activeElement)) cardForm().reveal(note);
      // Both answers to "Is this a second sale?" are seen together.
      var no = show && after && after.querySelector('[data-act="pos-same-sale"]');
      if (no && no.scrollIntoView) no.scrollIntoView({ block: 'nearest' });
    });
  }

  function renderReceipt(ctx, row) {
    var esc = ctx.esc;
    var money = ctx.money;
    var lines = (row.lines || []).map(function (line, index) {
      var off = row.offs && row.offs[index];
      return '<li>' + esc(line.name + (line.variant ? ' · ' + line.variant : '') + ' × ' + line.qty) + ' · ' + esc(money(line.priceCents * line.qty)) +
        (off ? '<div class="meta">' + esc(off.name + ' −' + money(off.offCents) + '. Now ' + money(off.paidCents) + '.') + '</div>' : '') + '</li>';
    }).join('');
    return '<article class="card pos-receipt" aria-label="Receipt"><h2>' + (row.free ? 'Free sale receipt' : 'Receipt ' + esc(row.id)) + '</h2>' +
      '<p>' + esc(row.buyer) + ' · ' + esc(schoolName(row.locationId)) + ' · ' + esc(row.methodLabel) + '</p>' +
      '<ul class="shop-lines">' + lines + '</ul>' +
      (row.discountCents ? '<p>' + (row.offs ? 'Discounts' : 'Promo ' + esc(row.promo || '')) + ' −' + esc(money(row.discountCents)) + '</p>' : '') +
      (row.taxCents ? '<p>Sales tax ' + esc(money(row.taxCents)) + '</p>' : '') +
      (row.feeCents ? '<p>Card or bank fee ' + esc(money(row.feeCents)) + '</p>' : '') +
      '<p><strong>' + esc(money(row.totalCents)) + '</strong></p>' +
      '<p class="meta">' + esc(row.note) + '</p>' +
      (row.emailRef ? '<button type="button" class="big" data-act="tx-receipt" data-ask="1" data-ref="' + esc(row.emailRef) + '" data-about="' + esc([row.buyer, money(row.totalCents)].filter(Boolean).join(' · ')) + '">Email the receipt to someone</button>' : '') + '</article>';
  }

  function inventoryPage(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var q = invQuery.trim().toLowerCase();
    var wanted = function (item) {
      if (invFilter === 'hidden') return item.active === false;
      if (item.active === false) return false;
      if (invFilter === 'low') return itemNeedsAttention(item);
      if (invFilter === 'out') return item.stockQty === 0 || (item.locations || []).some(function (row) { return row.qty <= 0; });
      return true;
    };
    var found = cards(books(), '').map(function (card) {
      var rows = card.rows.filter(wanted);
      if (q && (card.name + ' ' + card.category).toLowerCase().indexOf(q) < 0) {
        rows = rows.filter(function (item) { return (item.name + ' ' + item.sku + ' ' + variantSummary(item)).toLowerCase().indexOf(q) >= 0; });
      }
      return { card: card, rows: rows };
    }).filter(function (entry) { return entry.rows.length; });
    var filters = [['all', 'All'], ['low', 'Low'], ['out', 'Out'], ['hidden', 'Hidden']].map(function (pair) {
      var on = invFilter === pair[0];
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="pos-inv-filter" data-id="' + pair[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(pair[1]) + '</button>';
    }).join('');
    var body = found.length ? found.slice(0, shown).map(function (entry) {
      var card = entry.card;
      var sizes = card.rows.length;
      return '<article class="card pos-group"><div class="pos-group-head"><span class="pos-inv-item">' + thumbHtml(card, esc) + '<span><strong>' + esc(card.name) + '</strong>' +
        '<div class="meta">' + esc(card.category) + ' · ' + esc(priceText(money, card)) + ' · ' + sizes + (sizes === 1 ? ' item' : ' sizes or colors') + '</div></span></span>' +
        '<button type="button" class="textbtn" data-act="pos-edit-card" data-id="' + esc(card.id) + '">Edit product or add sizes</button></div>' +
        entry.rows.map(function (item) { return sizeRow(ctx, card, item); }).join('') + '</article>';
    }).join('') : '<p class="quiet">No items in this filter.</p>';
    return '<section class="pos-inventory" aria-label="Inventory">' +
      '<div class="split"><label>Search inventory<input id="pos-inv-q" value="' + esc(invQuery) + '" placeholder="Name, SKU, size, or rank" autocomplete="off"></label>' +
      '<button type="button" class="big primary" data-act="pos-new">Add product</button></div>' +
      '<div class="chips">' + filters + '</div>' +
      '<p class="meta">Every size has its own count at each school. Hidden items are not on the register.</p>' +
      itemFormHtml(ctx) + adjustFormHtml(ctx) + customPricesHtml(ctx) + (root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.card(adminCtx(ctx)) : '') +
      (root.CrmUpgradePromoAdmin ? root.CrmUpgradePromoAdmin.card(ctx) : '') + picksHtml(ctx) +
      '<div class="pos-inv">' + body + '</div>' + moreButton(found.length) + '</section>';
  }

  /** One size of a product, with its count at each school. */
  function sizeRow(ctx, card, item) {
    var esc = ctx.esc;
    var hidden = item.active === false;
    var cells = SCHOOLS.map(function (school) {
      var qty = locQty(item, school[0]);
      return '<span class="pos-qty"><span class="pos-qty-school">' + esc(school[1]) + '</span><span>' + (qty == null ? '—' : qty) + ' ' + stockBadge(locationStatus(qty, item.lowStockAt)) + '</span></span>';
    }).join('');
    var pool = unassigned(item);
    return '<div class="pos-inv-row' + (hidden ? ' is-hidden' : '') + '"><span><strong>' + esc(variantSummary(item) || 'One size') + '</strong>' +
      (hidden ? ' <span class="badge">Hidden</span>' : '') +
      '<div class="meta">' + esc(item.sku + ' · ' + ctx.money(item.priceCents) + ' · ' + (item.costCents == null ? 'Cost n/a' : 'Cost ' + ctx.money(item.costCents))) + '</div>' +
      (item.name !== card.name && !item.productGroup ? '<div class="meta">' + esc(item.name) + '</div>' : '') +
      (pool > 0 ? '<div class="meta">Not assigned to a school: ' + pool + '</div>' : '') +
      (item.stockQty == null && !(item.locations || []).length ? '<div class="meta">Not counted</div>' : '') + '</span>' + cells +
      '<span class="pos-inv-actions"><button type="button" class="textbtn" data-act="pos-adjust" data-id="' + esc(item.id) + '">Adjust stock</button>' +
      '<button type="button" class="textbtn" data-act="pos-edit" data-id="' + esc(item.id) + '">Edit</button>' +
      '<button type="button" class="textbtn" data-act="pos-hide" data-id="' + esc(item.id) + '" data-on="' + (hidden ? '1' : '') + '">' + (hidden ? 'Show' : 'Hide') + '</button></span></div>';
  }

  /** Three uses: a new product, one size (mode 'row'), or everything its sizes share (mode 'card'). */
  function itemFormHtml(ctx) {
    if (!itemForm) return '';
    var esc = ctx.esc;
    var f = itemForm;
    var isRow = f.mode === 'row';
    var isNew = f.mode === 'new';
    function box(id, label, value, placeholder, extra) {
      return '<label>' + esc(label) + '<input id="' + id + '" value="' + esc(typed(f, id, value)) + '" placeholder="' + esc(placeholder || '') + '" autocomplete="off"' + (extra || '') + '></label>';
    }
    var several = f.mode === 'card' ? 'Different by size' : '';
    var decimal = ' inputmode="decimal"';
    var photo = String(typed(f, 'pos-item-photo', f.photoUrl)).trim();
    var photoOk = /^https?:\/\//i.test(photo);
    var category = typed(f, 'pos-item-category', isNew ? f.category : KEEP_CATEGORY);
    var categories = (isNew ? [] : [[KEEP_CATEGORY, 'Keep current category' + (f.category ? ' (' + f.category + ')' : '')]])
      .concat(categoryChoices(f.category).map(function (name) { return [name, name]; }));
    var brands = (f.brand ? [] : [['', 'Different by size']]).concat([['lvlup', 'LVLUP'], ['goninja', 'Go Ninja'], ['shared', 'Shared']]);
    var others = isRow ? (f.variants || []).slice(1).map(variantLabel).filter(Boolean) : [];
    var html = '<form class="card inv-form"><h3>' + (isNew ? 'New product' : isRow ? 'Edit ' + esc(f.name) + (f.title ? ' · ' + esc(f.title) : '') : 'Edit ' + esc(f.name) + ', all sizes') + '</h3>' +
      box('pos-item-name', 'Name', f.name) +
      (isRow ? '<p class="meta">A new name moves only this size to its own card. To rename every size, use Edit product.</p>' : '') +
      box('pos-item-description', 'Description', f.description, several || 'Short description') +
      '<div class="inv-grid"><label>Brand<select id="pos-item-brand">' + options(brands, typed(f, 'pos-item-brand', f.brand), esc) + '</select></label>' +
      '<label>Category<select id="pos-item-category">' + options(categories, category, esc) + '</select></label></div>' +
      box('pos-item-photo', 'Photo URL', photo, 'https://') +
      '<div class="pos-photo-preview" id="pos-item-photo-preview">' +
      (photoOk ? '<img class="pos-thumb" alt="" src="' + esc(photo) + '" onerror="this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'pos-thumb pos-thumb-fallback\'}))">' : '<span class="pos-thumb pos-thumb-fallback" aria-hidden="true"></span>') +
      '<span class="meta">Optional photo. Leave blank to keep the current picture on edit.</span></div>' +
      '<div class="inv-grid">' + box('pos-item-price', 'Price, dollars', f.priceDollars, several || '22.00', decimal) +
      box('pos-item-cost', 'Cost, dollars', f.costDollars, several || 'Blank if unknown', decimal) +
      box('pos-item-low', 'Low at', f.lowStockAt, several, ' inputmode="numeric"') + '</div>';
    if (isRow) {
      html += '<div class="inv-grid">' + box('pos-item-size', 'Size or color', f.size, 'YM') +
        box('pos-item-color', 'Color name or #code', f.color, 'Navy') + box('pos-item-rank', 'Belt rank', f.rank, 'Yellow') + '</div>' +
        (others.length ? '<p class="meta">Other sizes stay on this item: ' + esc(others.join(', ')) + '. They share one count.</p>' : '') +
        box('pos-item-group', 'Show on this card', f.productGroup, 'Blank uses the name above') +
        '<p class="meta">Wrong card? Type the name of the card this size belongs on.</p>';
    } else {
      html += '<div class="inv-grid">' + box('pos-item-sizes', isNew ? 'Sizes' : 'Add sizes', '', 'YM, YL, AS') +
        box('pos-item-colors', isNew ? 'Colors' : 'In these colors', '', 'Red, Black') + '</div>' +
        (f.mixedPrices ? box('pos-item-new-price', 'Price for the new sizes, dollars', '', 'Needed when you add sizes', decimal) : '') +
        '<p class="meta">Put a comma between each one. Every size and color gets its own count, starting with none.' + (isNew ? ' Leave both blank for a one-size item.' : '') + ' Gift cards are not counted.</p>' +
        (isNew ? box('pos-item-sku', 'SKU', '', 'Leave blank to make one from the name') : '');
    }
    f.fresh = false;
    return html + '<div class="event-actions"><button type="button" class="big primary" data-act="pos-item-save"' + (f.busy ? ' disabled' : '') + '>' + (f.busy ? 'Saving…' : isNew ? 'Add product' : 'Save') + '</button>' +
      '<button type="button" class="big" data-act="pos-item-cancel">Cancel</button></div></form>';
  }

  function adjustFormHtml(ctx) {
    if (!adjustForm) return '';
    var esc = ctx.esc;
    var f = adjustForm;
    var item = findItem(f.itemId);
    if (!item) return '';
    var school = typed(f, 'pos-adj-school', f.school);
    var reason = typed(f, 'pos-adj-reason', 'received');
    var here = locQty(item, school);
    var pool = unassigned(item);
    var html = '<form class="card inv-form"><h3>Stock for ' + esc(item.name + (variantSummary(item) ? ' · ' + variantSummary(item) : '')) + '</h3>' +
      '<div class="inv-grid"><label>School<select id="pos-adj-school">' + options([['', 'Choose a school']].concat(schoolRows()), school, esc) + '</select></label>' +
      '<label>What happened<select id="pos-adj-reason">' + options(REASONS, reason, esc) + '</select></label>' +
      '<label>' + (reason === 'count' ? 'Pieces counted' : reason === 'adjust' ? 'Change, like 3 or -2' : 'How many') + '<input id="pos-adj-qty"' + (reason === 'adjust' ? '' : ' inputmode="numeric"') + ' value="' + esc(typed(f, 'pos-adj-qty', '')) + '" autocomplete="off"></label>' +
      (reason === 'transfer' ? '<label>Move to<select id="pos-adj-to"><option value="">Choose a school</option>' + options(schoolRows().filter(function (row) { return row[0] !== school; }), typed(f, 'pos-adj-to', ''), esc) + '</select></label>' : '') + '</div>' +
      '<p class="meta">' + (school ? esc(schoolName(school)) + ' has ' + (here == null ? 'no count yet' : here) + '.' : '') + (pool > 0 ? ' ' + pool + ' not assigned to a school.' : '') + '</p>' +
      '<label>Note<input id="pos-adj-note" value="' + esc(typed(f, 'pos-adj-note', '')) + '" placeholder="Optional" autocomplete="off"></label>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-adj-save"' + (f.busy ? ' disabled' : '') + '>' + (f.busy ? 'Saving…' : 'Save stock change') + '</button>' +
      '<button type="button" class="big" data-act="pos-adj-cancel">Cancel</button></div></form>';
    f.fresh = false;
    return html;
  }

  /** Sample orders only. Live, the server queues the short pieces with the sale. */
  function queueShort(ctx, locationId, short) {
    if (!short || !short.length) return;
    var who = buyerLabel(ctx);
    short.forEach(function (line) {
      deskLines.unshift({
        id: 'desk-' + line.itemId + '-' + deskLines.length,
        fromSale: true,
        buyerName: who,
        itemName: line.name,
        variant: line.variant || '',
        locationId: locationId,
        soldOn: today(),
        status: 'needs_ordering',
        note: 'Sold with none left at this school.',
        kind: line.kind || 'sold_short',
        qty: line.qty,
        itemId: line.itemId,
        actor: 'Front desk',
        statusAt: today(),
      });
    });
  }

  function moveSampleStock(moves, reason) {
    moves.forEach(function (move) {
      var item = findItem(move.itemId);
      var applied = item && applyStockMove(item, { reason: reason, locationId: move.locationId, qty: move.qty });
      if (applied && applied.ok && !applied.skipped) putCounts([{ itemId: item.id, stockQty: applied.stockQty, locations: applied.locations }]);
    });
  }

  /**
   * Move the chosen lines to a status, or back one step. Says it is saved only after the server does.
   * `money` is the answer to "what about the money" for an order paid in the app: { note } for no
   * refund, or { afterRefund } with the payment whose money already went back.
   */
  function setDeskStatus(ctx, ids, status, money) {
    var paid = status === 'canceled' && !money ? ids.map(known).filter(owesAnswer) : [];
    if (paid.length) {
      // One line: ask. Several: nothing moves until each paid one has its own answer.
      if (ids.length === 1) deskAsk = { id: ids[0], why: false, note: '' };
      else toast(ctx, 'bad', 'Choose what happens to the money first. Nothing was changed.');
      if (ctx && ctx.render) ctx.render();
      return;
    }
    var before = ids.map(known);
    deskSelected = {};
    if (!(ctx && ctx.live && ctx.api)) {
      var updated = applyDeskStatuses(deskLines, ids, status, 'Front desk', today());
      deskLines = updated.lines;
      moveSampleStock(updated.received, 'received');
      moveSampleStock(updated.handed, 'sold');
      return;
    }
    if (deskBusy) return;
    deskBusy = true;
    var sent = status === 'undo' ? { ids: ids, undo: true } : { ids: ids, status: status };
    if (money && money.afterRefund) sent.afterRefund = money.afterRefund;
    else if (money) { sent.noRefund = true; sent.note = money.note; }
    ctx.api('/v1/pro-shop/desk/status', { method: 'POST', body: sent }).then(function (res) {
      deskBusy = false;
      var body = (res && res.ok && res.body) || {};
      if (!Array.isArray(body.lines)) {
        deskState = '';
        toast(ctx, 'bad', errorText(res, 'Not saved. Check the connection and try again.'));
        return;
      }
      deskAsk = null;
      body.lines.forEach(putDeskLine);
      if (body.moved) liveKey = '';
      // The server only counts emails when an order from the app just became ready.
      var first = status === 'undo' ? 'Undone.'
        : status === 'ready_for_pickup' && body.readyNotSent > 0 ? 'Marked ready. The email did not go out. Tell the family.'
        : status === 'ready_for_pickup' && typeof body.readyEmailed === 'number' ? (body.readyEmailed > 0 ? 'Marked ready. We emailed the family.' : 'Marked ready.')
        : status === 'needs_ordering' && body.moved && before.some(function (line) { return line.fromApp && line.stockAddedQty > 0; }) ? 'Moved to Needs ordering. Count the shelf for this item.'
        : 'Saved.';
      var notes = [first];
      if (status === 'canceled' && body.lines.some(function (line) { return line.fromSale && !line.fromApp && !known(line.id).fromApp && !(known(line.id).moneyBack || {}).all; })) notes.push('This was sold at the register. Refund the family separately if they paid.');
      (body.short || []).forEach(function (row) { notes.push('The count for ' + row.itemName + ' was ' + row.qty + ' short. Count the shelf.'); });
      toast(ctx, notes.length > 1 || body.readyNotSent > 0 ? 'bad' : 'ok', notes.join(' '));
    });
  }

  function known(id) { return deskLines.filter(function (row) { return row.id === id; })[0] || {}; }

  /** Money that went back for a custom uniform or belt, so nobody buys one that is not paid for. */
  function moneyBackHtml(line, esc) {
    var back = line.moneyBack;
    if (!back) return '';
    var amount = '$' + (back.cents / 100).toFixed(2);
    return '<p class="sc-money-back">' + esc(!back.all ? amount + ' was given back. The rest is paid.'
      : 'All the money went back (' + amount + ').' + (line.status === 'needs_ordering' ? ' Do not order it.' : '')) + '</p>';
  }

  function putDeskLine(line) {
    var at = deskLines.map(function (row) { return row.id; }).indexOf(line.id);
    if (at < 0) deskLines.unshift(line);
    // The answer to a new status has no choices and no money on it. Those stay as they were read.
    else deskLines[at] = Object.assign({}, deskLines[at], line);
  }

  /** Orders and unfinished sales, read when the tab opens and after something changes them. */
  function loadDesk(ctx) {
    if (!ctx.live || !ctx.api || deskState) return;
    deskState = 'loading';
    ctx.api('/v1/pro-shop/desk').then(function (res) {
      var body = (res && res.ok && res.body) || {};
      if (Array.isArray(body.lines) && !body.migrationRequired) {
        deskLines = body.lines;
        deskMore = body.more === true;
        deskState = 'ready';
      } else {
        deskState = 'error';
        deskError = body.migrationRequired ? 'Shop orders are not set up yet.' : errorText(res, 'Orders did not load.');
      }
      if (ctx.render) ctx.render();
    });
    loadOpenSales(ctx);
  }

  function loadOpenSales(ctx) {
    if (!ctx.live || !ctx.api) return;
    // On one side of the CRM the list is asked for that side, and holds only its locations.
    var side = root.CrmSide && root.CrmSide.query ? root.CrmSide : null;
    ctx.api('/v1/pro-shop/sales/unfinished' + (side ? side.query().map(function (one) { return '?' + one; }).join('') : '')).then(function (res) {
      var had = openSales.length;
      openSales = (res && res.ok && res.body && Array.isArray(res.body.sales)) ? res.body.sales : [];
      if (side) openSales = openSales.filter(function (sale) { return side.holds(sale.locationId); });
      if ((had || openSales.length) && ctx.render) ctx.render();
    });
  }

  /** A sale counts as stopped after a minute. A page that was loaded again right after it asks once more. */
  function askSoon(ctx) {
    if (!ctx.live || !root.setTimeout) return;
    var wait = root.setTimeout(function () { if (!saleBusy) loadOpenSales(ctx); }, 65000);
    if (wait && wait.unref) wait.unref();
  }

  /** '2026-12-24' as 'Dec 24, 2026', and a saved time as 'Dec 24, 3:05 PM' in Chicago. */
  function showWhen(value) {
    var text = String(value || '');
    var day = /^\d{4}-\d{2}-\d{2}$/.test(text);
    var date = new Date(day ? text + 'T12:00:00Z' : text);
    if (!text || isNaN(date.getTime())) return text;
    return new Intl.DateTimeFormat('en-US', day
      ? { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }
      : { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
  }

  /** Every size in the shop by the words staff see, for the special order list. */
  function orderChoices() {
    var out = [];
    cards(books().filter(function (item) { return item.active !== false; }), '').forEach(function (card) {
      card.options.forEach(function (option) {
        out.push({ text: card.name + (option.variant ? ' · ' + option.label : ''), itemId: option.itemId, name: card.name, variant: option.variant });
      });
    });
    return out;
  }

  function orderFormHtml(ctx) {
    if (!orderForm) return '<button type="button" class="big" data-act="pos-order">Add a special order</button>';
    var esc = ctx.esc;
    var f = orderForm;
    function box(id, label, value, placeholder, extra) {
      return '<label>' + label + '<input id="' + id + '" value="' + esc(typed(f, id, value)) + '" placeholder="' + placeholder + '" autocomplete="off"' + (extra || '') + '></label>';
    }
    var html = '<form class="card inv-form" aria-label="Special order"><h3>Special order</h3>' +
      '<div class="inv-grid">' + box('pos-order-who', 'Member or guest', '', 'Name') +
      '<label>School<select id="pos-order-school">' + options([['', 'Choose a school']].concat(schoolRows()), typed(f, 'pos-order-school', f.school), esc) + '</select></label></div>' +
      box('pos-order-item', 'Item', '', 'Start typing, then pick from the list', ' list="pos-order-list"') +
      '<datalist id="pos-order-list">' + orderChoices().map(function (row) { return '<option value="' + esc(row.text) + '"></option>'; }).join('') + '</datalist>' +
      '<p class="meta">Pick from the list so the count changes when it arrives. You can also type something the shop does not carry.</p>' +
      '<div class="inv-grid">' + box('pos-order-size', 'Size or color', '', 'If it is not in the item name') + box('pos-order-qty', 'How many', '1', '', ' inputmode="numeric"') + '</div>' +
      box('pos-order-note', 'Note', '', 'Optional') +
      '<p class="meta">This does not take a payment.</p>' +
      '<div class="event-actions"><button type="button" class="big primary" data-act="pos-order-save"' + (f.busy ? ' disabled' : '') + '>' + (f.busy ? 'Saving…' : 'Save order') + '</button>' +
      '<button type="button" class="big" data-act="pos-order-cancel">Cancel</button></div></form>';
    f.fresh = false;
    return html;
  }

  function saveOrder(ctx) {
    var f = orderForm;
    if (!f || f.busy) return;
    var itemText = readValue('pos-order-item').trim();
    var pick = orderChoices().filter(function (row) { return row.text === itemText; })[0];
    var body = {
      requestKey: f.key,
      kind: 'special',
      buyerName: readValue('pos-order-who').trim(),
      locationId: readValue('pos-order-school'),
      itemName: pick ? pick.name : itemText,
      variant: (pick && pick.variant) || readValue('pos-order-size').trim(),
      qty: Number(readValue('pos-order-qty')),
      note: readValue('pos-order-note').trim(),
      soldOn: today(),
    };
    if (pick) body.itemId = pick.itemId;
    if (cardForm() && [body.buyerName, body.itemName, body.variant, body.note].some(cardForm().holds)) { toast(ctx, 'bad', 'Take the card number out of this order. Nothing was saved.'); return; }
    if (!body.buyerName || !body.itemName) { toast(ctx, 'bad', 'Add a name and an item.'); return; }
    if (!body.locationId) { toast(ctx, 'bad', 'Choose a school.'); return; }
    if (!(ctx.live && ctx.api)) {
      deskLines.unshift(Object.assign({ id: f.key, status: 'needs_ordering', actor: 'Front desk', statusAt: today() }, body));
      orderForm = null;
      if (ctx.render) ctx.render();
      return;
    }
    f.busy = true;
    if (ctx.render) ctx.render();
    ctx.api('/v1/pro-shop/desk', { method: 'POST', body: body }).then(function (res) {
      f.busy = false;
      if (res && res.ok && res.body && res.body.line) {
        putDeskLine(res.body.line);
        orderForm = null;
        toast(ctx, 'ok', 'Order saved.');
      } else {
        // The key stays, so pressing Save again after a dropped answer saves one order.
        toast(ctx, 'bad', errorText(res, 'Not saved. Check the connection and try again.'));
      }
    });
  }

  /** On the register: today's sales at this school that stopped before the end, so nobody rings one up twice. */
  function openHereHtml(ctx, schoolId) {
    var rows = openSales.filter(function (sale) {
      return (!schoolId || sale.locationId === schoolId) && sale.saleKey !== saleKey && !(earlierOpen() && sale.saleKey === earlier.key) && Date.now() - new Date(sale.startedAt).getTime() < 864e5;
    });
    if (!rows.length) return '';
    var more = rows.length - 3;
    return openSalesHtml(ctx, rows.slice(0, 3), rows.length === 1 ? 'This sale was not finished' : 'These sales were not finished', 'Look here before you charge the same person again. Update stock finishes a sale and takes its items off the shelf. It never charges.') +
      (more > 0 ? '<p class="meta">' + more + ' more under <button type="button" class="textbtn" data-act="pos-tab" data-tab="fulfillment">Orders</button></p>' : '');
  }

  function allOpenHtml(ctx) {
    return openSalesHtml(ctx, openSales, 'Sales to finish', 'Stock did not change for these sales. Update stock takes the pieces off the shelf and adds what is missing to Orders. It never charges.');
  }

  function openSalesHtml(ctx, rows, title, lead) {
    if (!rows.length) return '';
    var esc = ctx.esc;
    var how = {
      card: 'The card was charged.', cash: 'Check that the cash was recorded.', check: 'Check that the check was recorded.', none: 'No charge.',
    };
    return '<section class="card pos-open-sales" aria-label="' + title + '"><h2>' + title + '</h2>' +
      '<p class="meta">' + lead + '</p>' +
      rows.map(function (sale) {
        var lines = (sale.lines || []).map(function (line) { return line.name + (line.variant ? ' · ' + line.variant : '') + ' × ' + line.qty; }).join(', ');
        var byHand = sale.method === 'cash' || sale.method === 'check';
        var unpaid = byHand && sale.paid === false;
        var gone = sale.moneyBack === 'returned';
        var said = gone ? 'The money for this sale was given back. If the items are still here, remove it. If the family kept them, update the stock.'
          : sale.moneyBack === 'unclear' ? 'The money for this sale may have gone back. Settle it under Billing, Charges to check, first.'
          : unpaid ? 'No ' + sale.method + ' payment was saved for this sale. ' + (ctx.mayCash === false ? 'If the family paid, ask an owner to ring it up again, then remove this one.' : 'If the family paid, ring it up again, then remove this one.')
          : byHand && sale.paid ? 'The ' + sale.method + ' was recorded.'
          : sale.method === 'card' && sale.totalCents ? 'The card was charged ' + ctx.money(sale.totalCents) + '.' : how[sale.method] || '';
        // Taking it off the list does not give the money back.
        var charged = sale.method === 'card' && sale.totalCents && !gone && !sale.checkInvoice;
        // The family paid in the app and the money is still there: it is handed over or refunded, never just removed.
        var keep = sale.fromApp === true && sale.paid === true && !sale.moneyBack;
        // An app order nobody has an answer for. It goes on Orders only once somebody knows it was charged, and
        // taking it off the list tells the family "not charged", so only an owner or a manager is offered that.
        var unsure = sale.fromApp === true && sale.paid !== true;
        return '<div class="pos-open-sale"><div><strong>' + esc(sale.buyerName) + '</strong> · ' + esc(schoolName(sale.locationId)) + ' · ' + esc(showWhen(sale.startedAt)) +
          (sale.fromApp === true ? ' <span class="badge">Ordered in the app</span>' : '') +
          '<div class="meta">' + esc(lines) + '. ' + (sale.checkInvoice ? '' : esc(said)) + '</div>' +
          (unsure ? '<p class="note">This card may or may not have been charged.' + (sale.checkInvoice ? ' Look for ' + esc(sale.checkInvoice) + ' in Authorize.net first.' : '') + ' Then say what you found under Billing, Charges to check. Do not hand anything over yet.</p>'
            : sale.checkInvoice ? '<p class="note">This card may or may not have been charged. Look for ' + esc(sale.checkInvoice) + ' in Authorize.net first. If it is there, press Update stock.</p>' : '') + '</div>' +
          '<div class="event-actions">' + (unpaid || unsure ? '' : '<button type="button" class="big primary" data-act="pos-sale-finish" data-id="' + esc(sale.saleKey) + '"' + (deskBusy ? ' disabled' : '') + '>Update stock</button>') +
          (keep ? '<p class="meta">This was paid in the app. Press Update stock, or refund it on Sales.</p>'
            : unsure && sale.canSettle !== true ? '<p class="meta">Ask an owner or a manager to look this payment up.</p>'
            : '<button type="button" class="big" data-act="pos-sale-drop" data-id="' + esc(sale.saleKey) + '"' + (deskBusy ? ' disabled' : '') + '>' + (dropKey === sale.saleKey ? (unsure ? 'Remove it? The family is told it was not charged.' : charged ? 'Remove it? The card stays charged.' : 'Remove without changing stock?') : unpaid || gone || charged ? 'Remove' : 'This sale did not happen') + '</button>') + '</div></div>';
      }).join('') + '</section>';
  }

  function settleSale(ctx, saleKey, action) {
    if (deskBusy) return;
    deskBusy = true;
    if (ctx.render) ctx.render();
    shelf(ctx, { action: action, saleKey: saleKey }).then(function (res) {
      deskBusy = false;
      dropKey = '';
      if (!res.ok) { toast(ctx, 'bad', errorText(res, 'Not saved. Check the connection and try again.')); return; }
      openSales = openSales.filter(function (sale) { return sale.saleKey !== saleKey; });
      putCounts(res.body && res.body.items);
      deskState = '';
      salesChanged();
      toast(ctx, 'ok', action === 'finish' ? 'Stock updated for that sale.' : 'Removed. Stock was not changed.');
    });
  }

  /** What is in the form right now, so a redraw does not wipe it. */
  function typedMisc() {
    if (typeof document === 'undefined') return {};
    if (due) return document.getElementById('pos-misc-amt') ? { amount: readValue('pos-misc-amt') } : {};
    if (!document.getElementById('pos-misc-desc')) return {};
    return { desc: readValue('pos-misc-desc'), amount: readValue('pos-misc-amt'), cat: readValue('pos-misc-cat'), note: readValue('pos-misc-note'), taxable: isChecked('pos-misc-tax') };
  }

  /** The fee a card or bank payment adds. Only tuition has one here. The server works it out again. */
  function dueFee() {
    var method = payCard();
    return due && method ? (method.methodType === 'bank' ? due.bankFeeCents : due.cardFeeCents) || 0 : 0;
  }

  function saveButton(ctx, school, total, plain) {
    return noteHtml(ctx) + payButton(ctx, 'pos-misc-save',
      saleBusy ? 'Working…' : total && payCard() ? chargeLabel(ctx, 'misc', school, total) : ctx.live && (payMethod === 'card' || payMethod === 'new') ? 'Review charge' : plain);
  }

  /** The form when the register was opened to take one payment. */
  function dueForm(ctx) {
    var esc = ctx.esc;
    var money = ctx.money;
    var draft = Object.assign({}, miscDraft, typedMisc());
    var amount = draft.amount == null ? (due.cents ? (due.cents / 100).toFixed(2) : '') : draft.amount;
    var fee = dueFee();
    return '<form class="card inv-form" aria-label="' + esc(due.title) + '"><h3>' + esc(due.title) + '</h3><p><strong>' + esc(due.desc) + '</strong></p>' +
      (due.fixed
        ? '<div class="split"><span>Price</span><span>' + esc(money(due.cents)) + '</span></div>' + (fee ? '<div class="split"><span>Card or bank fee</span><span>' + esc(money(fee)) + '</span></div>' : '') +
          '<div class="split"><strong>Total</strong><strong>' + esc(money(due.cents + fee)) + '</strong></div>'
        : '<label>Amount, dollars<input id="pos-misc-amt" value="' + esc(amount) + '" inputmode="decimal" placeholder="35.00"></label>' +
          (due.cents ? '' : '<p class="meta">This event has more than one price. Enter the one they chose.</p>')) +
      '<p class="meta">Payment for ' + esc(due.who) + '. ' + (ctx.mayCash === false ? 'Choose the card above. If they have none, ask an owner.' : 'Choose cash, check, or a card above.') + '</p>' +
      saveButton(ctx, sellingSchool(ctx), draft.total, 'Record payment') + '</form>';
  }

  function miscForm(ctx) {
    if (!miscOpen) return '';
    if (locked() && sent) {
      return '<div class="card inv-form"><h3>' + ctx.esc(due ? due.title : 'Other charge') + '</h3><div class="split"><strong>' + ctx.esc(miscDraft ? miscDraft.desc : '') + '</strong><strong>' + ctx.esc(ctx.money(sent.cents)) + '</strong></div>' +
        saveButton(ctx, sent.school, sent.cents, 'Try again') + '</div>';
    }
    if (due) return dueForm(ctx);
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
      '<p class="meta">Sale for ' + esc(buyerLabel(ctx)) + '. Uses the same payment choice as the cart. ' + (ctx.live ? 'Not for tuition or an event sign-up. Take those from the member’s profile or the event’s roster, so they show as paid.' : 'This does not charge a card.') + '</p>' + cashPicker(ctx) +
      saveButton(ctx, school, draft.total, 'Save charge') + '</form>';
  }

  /** The school whose orders are shown. */
  function deskScope(ctx) {
    var scope = deskSchool || (ctx.schoolId && ctx.schoolId()) || 'all';
    return schoolRows().some(function (row) { return row[0] === scope; }) ? scope : 'all';
  }

  function visibleOrders(ctx) {
    var schoolId = deskScope(ctx);
    var rows = deskLines.filter(function (line) {
      if (schoolId !== 'all' && line.locationId !== schoolId) return false;
      if (deskFilter === 'open') return deskOpen(line.status);
      if (deskFilter === 'needs_fulfilling') return needsFulfilling(line);
      return deskFilter === 'all' || line.status === deskFilter;
    });
    if (deskFilter !== 'needs_fulfilling') return rows;
    // Oldest order first, and the pieces of one order next to each other.
    return rows.map(function (line, at) { return { line: line, at: at }; }).sort(function (a, b) {
      return ((a.line.appOrder || {}).number || 0) - ((b.line.appOrder || {}).number || 0) || a.at - b.at;
    }).map(function (row) { return row.line; });
  }

  /** The buttons staff use most on an order paid in the app, so nobody has to open the list of statuses. */
  function appStepsHtml(ctx, line) {
    if (!ctx.live || !line.fromApp || notPaidYet(line) || (deskAsk && deskAsk.id === line.id)) return '';
    var steps = line.status === 'received' ? [['ready_for_pickup', 'Ready for pickup', ' primary'], ['picked_up', 'Picked up', ''], ['needs_ordering', 'Needs ordering', '']]
      : line.status === 'ready_for_pickup' ? [['picked_up', 'Picked up', ' primary']] : [];
    if (!steps.length) return '';
    return '<div class="sc-choices"><div class="event-actions">' + steps.map(function (step) {
      return '<button type="button" class="big' + step[2] + '" data-act="pos-desk-step" data-id="' + ctx.esc(line.id) + '" data-to="' + step[0] + '"' + (deskBusy ? ' disabled' : '') + '>' + step[1] + '</button>';
    }).join('') + '</div></div>';
  }

  /** Asked before an order paid in the app is canceled. Nothing is canceled until one answer is chosen. */
  function moneyAskHtml(ctx, line) {
    if (!deskAsk || deskAsk.id !== line.id) return '';
    var esc = ctx.esc;
    var off = deskBusy ? ' disabled' : '';
    var back = '<button type="button" class="big" data-act="pos-desk-ask-close"' + off + '>Go back</button>';
    // Money by amount already went back and covers this piece. Any desk login may take the pickup off. Nothing is refunded twice.
    if (moneyIsBack(line)) {
      return '<div class="sc-choices"><div class="note" role="group" aria-label="Cancel a paid order"><p><strong>This was paid in the app. What about the money?</strong></p>' +
        '<p>' + esc(ctx.money(pieceLeft(line))) + ' for this already went back to the family.</p><div class="event-actions">' +
        '<button type="button" class="big primary" data-act="pos-desk-moneyback" data-id="' + esc(line.id) + '"' + off + '>Cancel the pickup</button>' + back + '</div></div></div>';
    }
    if (!(line.appOrder && line.appOrder.canRefund)) {
      return '<div class="sc-choices"><div class="note" role="group" aria-label="Cancel a paid order"><p><strong>This was paid in the app. What about the money?</strong></p>' +
        '<p>Only an owner or a manager can cancel a paid order. Ask one of them.</p><div class="event-actions">' + back + '</div></div></div>';
    }
    return '<div class="sc-choices"><div class="note" role="group" aria-label="Cancel a paid order"><p><strong>This was paid in the app. What about the money?</strong></p>' +
      (deskAsk.why ? '<label>Say why there is no refund.<input id="pos-desk-why" maxlength="200" autocomplete="off" value="' + esc(deskAsk.note || '') + '"></label>' : '') +
      '<div class="event-actions">' + (deskAsk.why ? '' : '<button type="button" class="big primary" data-act="pos-desk-refund" data-id="' + esc(line.id) + '"' + off + '>Refund and cancel</button>') +
      '<button type="button" class="big" data-act="pos-desk-norefund" data-id="' + esc(line.id) + '"' + off + '>Cancel with no refund</button>' + back + '</div></div></div>';
  }

  /** Refund and cancel: the sale opens on the Sales tab, where the refund asks about the pickup. */
  function refundAppLine(ctx, id) {
    var line = known(id);
    var ref = line.appOrder && line.appOrder.paymentRef;
    deskAsk = null;
    if (!ref || !root.CrmSalesDesk) {
      toast(ctx, 'bad', 'This payment is not on the Sales tab yet. Look under Sales to finish, or try again in a few minutes. Nothing was changed.');
      return;
    }
    view = 'sales';
    // The Sales page opens Refund items with this piece chosen and "Cancel the pickup" set. Nothing is sent from here.
    if (root.CrmSalesDesk.openRefund) { root.CrmSalesDesk.openRefund(ctx, ref, { lineNo: line.appOrder.lineNo, order: 'cancel' }); return; }
    root.CrmSalesDesk.handle('pos-sales-open', { getAttribute: function (name) { return name === 'data-ref' ? ref : null; } }, ctx, salesShop(ctx));
    toast(ctx, 'ok', 'Press Refund items, choose this item, and choose Cancel the pickup. Nothing was changed yet.');
  }

  /** What this student already paid for in the app and has not picked up. Asked once for each student picked. */
  function loadAppOwed(ctx) {
    var row = buyerRow(ctx);
    if (!ctx.live || !ctx.api || buyer.kind !== 'member' || !row || !isUuid(row.id) || appOwed[row.id]) return;
    var id = row.id;
    var mine = appOwed[id] = { state: 'loading', lines: [] };
    ctx.api('/v1/pro-shop/app-orders?memberId=' + encodeURIComponent(id)).then(function (res) {
      var body = res && res.ok && res.body;
      mine.state = 'ready';
      // No answer, or a server without this list: the register stays as it is.
      mine.lines = body && Array.isArray(body.lines) ? body.lines : [];
      if (mine.lines.length && appOwed[id] === mine && ctx.render) ctx.render();
    });
  }

  function appOwedHtml(ctx) {
    var row = buyerRow(ctx);
    var owed = buyer.kind === 'member' && row ? appOwed[row.id] : null;
    if (!owed || !owed.lines.length) return '';
    var items = owed.lines.map(function (line) { return line.name + (line.variant ? ' · ' + line.variant : '') + (line.qty > 1 ? ' × ' + line.qty : ''); }).join(', ');
    return '<p class="note pos-app-owed" role="status">' + ctx.esc((row.first || 'This student') + ' has an order from the app that is already paid: ' + items + '. Do not ring it up again.') + '</p>';
  }

  /** Ticked orders that are on screen. A tick on an order staff cannot see never counts. */
  function pickedOrders(ctx) {
    return visibleOrders(ctx).filter(function (line) { return deskSelected[line.id] && deskOpen(line.status); });
  }

  /**
   * The steps a line can be moved to. A free ADP weapon that has not come in yet cannot be marked ready for
   * pickup or picked up: the line holds no piece, so the count would stay as it is. Received comes first.
   * The server sets `freeAdp` on those lines and refuses both steps too.
   */
  function statusChoices(line) {
    if (line.freeAdp !== true || (line.status !== 'needs_ordering' && line.status !== 'ordered')) return DESK_STATUSES;
    return DESK_STATUSES.filter(function (pair) { return pair[0] !== 'picked_up' && pair[0] !== 'ready_for_pickup'; });
  }

  function fulfillmentPage(ctx) {
    loadDesk(ctx);
    var esc = ctx.esc;
    var mine = schoolRows();
    var schoolId = deskScope(ctx);
    if (schoolId !== deskShown) { deskShown = schoolId; deskSelected = {}; }
    if (deskState === 'error') {
      return '<section class="pos-fulfillment" aria-label="Orders"><div class="note" role="alert"><p>' + esc(deskError) + '</p><button type="button" class="big" data-act="pos-desk-retry">Try again</button></div></section>';
    }
    if (deskState === 'loading' && !deskLines.length) return '<section class="pos-fulfillment" aria-label="Orders"><p class="meta" role="status">Loading orders…</p></section>';
    var schoolLines = deskLines.filter(function (line) { return schoolId === 'all' || line.locationId === schoolId; });
    var counts = deskCounts(schoolLines);
    // The chip is only there while an order from the app waits. When the last one is done, show the open orders again.
    if (deskFilter === 'needs_fulfilling' && !counts.needs_fulfilling) deskFilter = 'open';
    if (deskAsk && !owesAnswer(known(deskAsk.id))) deskAsk = null;
    var visible = visibleOrders(ctx);
    function chip(act, id, label, on) {
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-id="' + esc(id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(label) + '</button>';
    }
    var schoolChips = (mine.length > 1 ? [['all', 'All schools']] : []).concat(mine).map(function (row) {
      return chip('pos-desk-school', row[0], row[1], schoolId === row[0]);
    }).join('');
    var statusChips = (counts.needs_fulfilling ? [['needs_fulfilling', 'Needs fulfilling']] : []).concat([['open', 'Open']], DESK_STATUSES, [['all', 'All']]).map(function (pair) {
      return chip('pos-desk-filter', pair[0], pair[1] + (pair[0] === 'all' ? '' : ' (' + (counts[pair[0]] || 0) + ')'), deskFilter === pair[0]);
    }).join('');
    var picked = pickedOrders(ctx).length;
    var bulk = picked ? '<div class="split"><label>Move ' + picked + ' selected to<select id="pos-desk-bulk">' + options(DESK_STATUSES, 'ordered', esc) + '</select></label>' +
      '<button type="button" class="big" data-act="pos-desk-bulk"' + (deskBusy ? ' disabled' : '') + '>Save</button></div>' : '';
    var rows = visible.length ? visible.map(function (line) {
      var open = deskOpen(line.status);
      return '<div class="pos-desk-row"><label>' + (open ? '<input type="checkbox" aria-label="Select ' + esc(line.buyerName) + '" data-act="pos-desk-check" data-id="' + esc(line.id) + '"' + (deskSelected[line.id] ? ' checked' : '') + '>' : '') + '</label>' +
        '<span><strong>' + esc(line.buyerName) + '</strong><div class="meta">' + esc(line.itemName) + (line.variant ? ' · ' + esc(line.variant) : '') + ' × ' + line.qty + '</div>' +
        (line.fromApp ? '<div class="meta"><span class="badge">' + (notPaidYet(line) ? 'Payment being checked' : 'Paid in the app') + '</span>' + (line.appOrder ? ' Order ' + esc(line.appOrder.number) : '') + '</div>' +
          (notPaidYet(line) && open ? '<div class="meta">Nobody knows yet if this card was charged. Do not hand it over. Look it up under Billing, Charges to check.</div>' : '') : '') + '</span>' +
        '<span>' + esc(schoolName(line.locationId)) + '</span>' +
        '<span>' + esc(showWhen(line.soldOn)) + '</span>' +
        '<span><select aria-label="Status" data-act="pos-desk-one" data-id="' + esc(line.id) + '"' + (open && !deskBusy ? '' : ' disabled') + '>' + options(statusChoices(line), line.status, esc) + '</select>' +
        '<div class="meta">' + esc([line.actor || 'Front desk', showWhen(line.statusAt)].join(' · ')) + '</div>' +
        (ctx.live && line.status !== 'needs_ordering' ? '<button type="button" class="textbtn" data-act="pos-desk-undo" data-id="' + esc(line.id) + '"' + (deskBusy ? ' disabled' : '') + '>Undo last step</button>' : '') + '</span>' +
        '<span class="meta">' + esc(line.note || '') + '</span>' +
        (line.details ? '<div class="sc-choices">' + moneyBackHtml(line, esc) + madeHtml(line.details, esc) + '</div>' : '') +
        appStepsHtml(ctx, line) + moneyAskHtml(ctx, line) + '</div>';
    }).join('') : '<p class="empty-state"><strong>Nothing to order or hand over.</strong> Try another school or status.</p>';
    return '<section class="pos-fulfillment" aria-label="Orders">' +
      '<p class="lede">Items still to order, receive, or hand to a family.</p>' + (root.CrmAdpOrders ? root.CrmAdpOrders.card(ctx) : '') + allOpenHtml(ctx) + orderFormHtml(ctx) +
      '<div class="chips">' + schoolChips + '</div>' +
      '<div class="chips">' + statusChips + '</div>' + bulk +
      (deskMore ? '<p class="note">Only the newest 500 orders are shown. Finish or cancel old ones to see the rest.</p>' : '') +
      '<div class="pos-desk"><div class="pos-desk-row pos-desk-head"><span></span><span>Member or guest</span><span>School</span><span>Sold</span><span>Status</span><span>Note</span></div>' +
      rows + '</div></section>';
  }

  function salesPage(ctx) {
    if (!(ctx.live && ctx.api && root.CrmSalesDesk)) {
      return '<section class="card"><h2>Sales history</h2><p class="meta">Sales history loads with the live catalog.</p></section>';
    }
    loadDesk(ctx);
    // While the record of one sale is open it is the page. The report card would push it far below the screen.
    var oneSale = !!root.CrmSalesDesk.recordOpen && root.CrmSalesDesk.recordOpen();
    return (root.CrmShopDiscountAdmin && !oneSale ? root.CrmShopDiscountAdmin.report(adminCtx(ctx)) : '') + root.CrmSalesDesk.page(ctx, salesShop(ctx));
  }

  /** What the Sales page borrows from this one. */
  function salesShop(ctx) {
    return {
      schoolName: schoolName,
      showWhen: showWhen,
      unfinishedHtml: function () { return allOpenHtml(ctx); },
      /** Something was taken back, so what a student is owed and the discount report are read again. */
      discountsChanged: discountsChanged,
      /** Every item and size on the register, for an exchange. */
      choices: function (schoolId) {
        var out = [];
        cards(books().filter(function (item) { return item.active !== false; }), schoolId).forEach(function (card) {
          card.options.forEach(function (option) {
            var item = findItem(option.itemId);
            out.push({ itemId: option.itemId, name: item.name, variant: option.variant, priceCents: option.priceCents, here: onHand(item, schoolId) });
          });
        });
        return out;
      },
      stockChanged: function () { liveKey = ''; deskState = ''; },
      /** Back to the register with the same buyer and school. */
      sellTo: function (sale) {
        if (saleBusy || saleUnsure) { toast(ctx, 'bad', 'The last sale on the register is not settled. Finish it first.'); return; }
        view = 'register';
        resetSale();
        buyer = sale.memberId ? named(sale.memberId, sale.buyerName) : { kind: 'guest', id: '' };
        saleSchool = sale.locationId;
      },
    };
  }

  function salesChanged() {
    if (root.CrmSalesDesk) root.CrmSalesDesk.changed();
  }

  function page(ctx) {
    var esc = ctx.esc;
    lastCtx = ctx;
    lookWho(ctx);
    settlePay(ctx);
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
    if (deskState === 'error') deskState = '';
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
      promos = liveDeskNow() ? [] : [SAMPLE_PROMO];
      if (liveDeskNow()) items = [];
      liveShopState = liveDeskNow() ? 'idle' : '';
      return;
    }
    liveShopState = 'loading';
    liveShopError = '';
    ctx.api('/v1/shop/inventory').then(function (res) {
      if (res && res.ok && res.body && Array.isArray(res.body.items)) {
        liveItems = res.body.items.map(normalizeLive);
        mySchools = Array.isArray(res.body.schools) ? res.body.schools : null;
        liveShopState = 'ready';
        liveShopError = '';
        if (ctx.render) ctx.render();
        return;
      }
      liveItems = [];
      liveShopState = 'error';
      liveShopError = (res && res.offline)
        ? 'The CRM did not answer. The Pro Shop catalog could not be loaded.'
        : res && res.status === 403 ? 'Your login cannot use the shop.'
        : 'The GymDesk Pro Shop catalog could not be loaded.';
      if (ctx.render) ctx.render();
    });
    ctx.api('/v1/shop/promos').then(function (res) {
      var rows = res && res.ok && res.body && Array.isArray(res.body.promos) ? res.body.promos : null;
      promosFailed = !rows;
      promos = (rows || []).filter(function (row) { return row && row.code; });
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
      active: row.active !== false,
      productGroup: row.productGroup || '',
      variants: row.variants || [],
      stockQty: row.stockQty == null ? null : row.stockQty,
      locations: Array.isArray(row.locations) ? row.locations : [],
      photoUrl: row.photoUrl || row.photo_url || '',
      gymdeskProductId: row.gymdeskProductId || row.gymdesk_product_id || '',
      sample: row.sample,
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

  var METHOD_LABELS = { card: 'Card on file', new: 'New card', cash: 'Cash', check: 'Check', preview: 'No charge' };

  /** `paid` is what takePayment returned. A preview sale passes null. */
  function finishSale(ctx, lines, quote, locationId, paid, note, payer) {
    cashPayers = null;
    receipt = {
      id: paid && paid.reference ? paid.reference : (ctx && ctx.live ? (paid && paid.free ? 'Free sale' : 'No charge') : 'POS-SAMPLE-' + String(Date.now()).slice(-4)),
      // A free sale has no receipt number, so its heading is words and not "Receipt" with a number.
      free: !!(ctx && ctx.live && paid && paid.free && !paid.reference),
      buyer: payer.name,
      locationId: locationId,
      methodLabel: (paid && paid.methodLabel) || METHOD_LABELS[payer.method] || 'No charge',
      lines: lines,
      // What the server took off each line, when the sale had a discount.
      offs: paid && paid.offs ? paid.offs : null,
      discountCents: quote.discountCents,
      taxCents: (paid && paid.taxCents) || 0,
      feeCents: (paid && paid.feeCents) || 0,
      promo: quote.discountCents ? payer.promo : '',
      totalCents: quote.totalCents + ((paid && paid.taxCents) || 0) + ((paid && paid.feeCents) || 0),
      charged: !!(paid && paid.charged),
      note: note,
      // The receipt did not reach anyone, so staff can type an address.
      emailRef: paid && paid.paymentRef && ['no_email', 'bounced', 'not_sent'].indexOf(paid.receiptEmail) >= 0 ? paid.paymentRef : '',
    };
    // The sale is over. Only its receipt stays, so the next person starts with an empty register.
    var done = receipt;
    var up = cartOpen;
    // An Other charge was taken while items waited in the cart. They are the same buyer's next sale.
    var rest = cart.length ? { cart: cart, buyer: buyer, promo: promoCode, applied: promoApplied } : null;
    saleBusy = false;
    saleUnsure = '';
    resetSale();
    if (rest) { cart = rest.cart; buyer = rest.buyer; promoCode = rest.promo; promoApplied = rest.applied; }
    receipt = done;
    cartOpen = up;
    saleNote = note;
    answerSeen = false;
    salesChanged();
    if (paid && paid.offs) discountsChanged();
    if (paid && (paid.stockFailed || paid.amountUnsure)) toast(ctx, 'bad', note);
    else tell(ctx, 'ok', note);
    // The sale is done either way. Whether the card was kept is told when it is known.
    if (paid && paid.keeping) paid.keeping.then(function (text) {
      if (receipt !== done) { toast(ctx, /not saved/.test(text) ? 'bad' : 'ok', done.buyer + ':' + text); return; }
      done.note += text;
      saleNote = done.note;
      if (ctx.render) ctx.render();
    });
  }

  /** The items at their shop price. The server takes off the promo and adds the tax. */
  function paymentLines(lines, category, disc) {
    return lines.map(function (line, index) {
      var row = { category: category, description: line.name + (line.variant ? ' · ' + line.variant : ''), amountCents: line.priceCents, qty: line.qty, refId: line.sku || '' };
      // With a discount or a code the server also needs the size and the line's place in the stock list.
      if (disc) { row.variant = line.variant || ''; row.stockLine = index; }
      return row;
    }).filter(function (line) { return line.amountCents > 0; });
  }

  /** The discounts for a money route. There `line` counts the lines that are sent, and an item priced $0.00 is not sent. */
  function discountAsks(disc, lineItems) {
    return disc.discounts.map(function (ask) {
      var at = -1;
      lineItems.forEach(function (line, index) { if (line.stockLine === ask.line) at = index; });
      return Object.assign({}, ask, { line: at });
    });
  }

  /** The server's lines of a sale with a discount, for the receipt: one entry per cart line, null where nothing came off. */
  function offsOf(body) {
    return body && Array.isArray(body.lines) ? body.lines.map(function (line) {
      return line && line.discount && line.offCents ? { name: line.discount.name, offCents: line.offCents, paidCents: line.paidCents } : null;
    }) : null;
  }

  /** The same sale details for a card charge and for cash or a check. */
  function saleBody(input, body) {
    body.expectedTotalCents = input.quote.totalCents + input.taxCents + (input.feeCents || 0);
    if (input.due) body.due = input.due;
    body.lineItems = input.lines.map(function (line) { return Object.assign({ kind: input.kind, taxable: input.taxCents > 0 }, line); });
    if (input.disc) {
      // Which discount goes on which line, and the code. Never an amount for a rule. The server works out the price.
      body.discounts = discountAsks(input.disc, input.lines);
      if (input.disc.promoCode) body.promoCode = input.disc.promoCode;
    } else if (input.quote.discountCents) body.promoCode = input.payer.promo;
    return body;
  }

  /** The cart says it itself when it is on the screen. A message over the page would then cover the charge button. */
  function tell(ctx, tone, text) {
    var shown = view === 'register' && typeof document !== 'undefined' && document.getElementById('pos-cart') && (cartOpen || root.innerWidth >= 1000);
    if (!shown) toast(ctx, tone, text);
    else if (ctx && ctx.render) ctx.render();
  }

  function stopSale(ctx, message, unsure) {
    saleBusy = false;
    saleAsk = '';
    // A clear answer. The next try is a new one, with whatever is on the page then.
    if (!unsure) sent = null;
    saleUnsure = unsure || '';
    saleNote = message;
    noteNew = true;
    tell(ctx, 'bad', message);
    return null;
  }

  var CHECK_IT = 'Tap Check this charge. It will not charge twice.';
  function onCard(payer) { return payer.method === 'card' || payer.method === 'new'; }

  /** What staff see they are paying for: who, how, and the items. */
  function onPage() { return JSON.stringify([buyer.kind, buyer.id, payMethod, payMethod === 'card' ? savedId : '', miscOpen, cart]); }

  /**
   * Take the payment with `run`. A new card is first made into something that can be charged once.
   * The number itself never comes back here.
   */
  function pay(ctx, payer, school, cents, run) {
    var isNew = payer.method === 'new' && cents > 0;
    if (isNew && !cardForm().check()) return stopSale(ctx, 'Check the card first. Nothing was charged.');
    sent = { payer: payer, school: school, cents: cents, shown: onPage(), run: run };
    finding = false;
    if (!isNew) return run(ctx);
    saleBusy = true;
    saleNote = '';
    var card = cardForm().read();
    if (ctx.render) ctx.render();
    return card.then(function (typed) {
      payer.typed = typed;
      if (typed.walkIn && typed.walkIn.name) payer.name = typed.walkIn.name;
      run(ctx);
    }, function (err) {
      stopSale(ctx, ((err && err.message) || 'The card could not be read.') + ' Nothing was charged.');
      if (ctx.render) ctx.render();
    });
  }

  /**
   * Ask again about the try that has no answer. It is sent exactly as it was the first time. The page
   * is locked meanwhile. If it shows another buyer, card, or cart anyway, nothing is sent.
   */
  function checkAgain(ctx) {
    var typed = sent && sent.payer.typed;
    var inBoxes = typed ? cardForm().name() : '';
    if (!sent || sent.shown !== onPage() || (typed && inBoxes !== 'a new card' && inBoxes !== typed.name)) {
      return stopSale(ctx, 'The buyer, the card, or the items are not the same as in the first try, so nothing was sent this time. The first try may have been charged. Look for it in Authorize.net, then start a new sale.', saleUnsure);
    }
    return sent.run(ctx);
  }

  /**
   * Staff want to leave a sale whose answer never came. Ask what became of it first. This only reads, so
   * a charge that never got there is not made now. One that went through is finished here, and its receipt is shown.
   */
  function lookBeforeLeaving(ctx) {
    if (saleUnsure === 'free') { lookAtFreeSale(ctx); return; }
    var byCard = saleUnsure === 'charge';
    var held = saleUnsure;
    saleBusy = true;
    saleNote = 'Checking the first ' + (byCard ? 'charge' : 'payment') + '.';
    if (ctx.render) ctx.render();
    ctx.api('/v1/pos/charge?saleKey=' + encodeURIComponent(saleKey)).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      var body = (res.ok && res.body) || {};
      saleBusy = false;
      if (body.state === 'none' || body.state === 'declined') {
        saleUnsure = '';
        resetSale();
        saleNote = 'The first sale was not ' + (byCard ? 'charged' : 'recorded') + '. This is a new one.';
        tell(ctx, 'ok', saleNote);
        return;
      }
      mayLeave = true;
      if (body.state === 'paid' && sent) { checkAgain(ctx); return; }
      stopSale(ctx, body.state === 'unclear'
        ? 'There is still no answer for the first charge. Look for ' + body.invoiceNumber + ' in Authorize.net. Until somebody has, do not charge this card again for the same thing.'
        : 'The first ' + (byCard ? 'charge' : 'payment') + ' could not be checked, so it may have gone through. Try again in a moment, or look under Billing, Transactions first.', held);
    });
  }

  /** The same question for a free sale whose answer never came. It only reads. */
  function lookAtFreeSale(ctx) {
    var key = saleKey;
    saleBusy = true;
    saleNote = 'Checking the first try.';
    if (ctx.render) ctx.render();
    ctx.api('/v1/pro-shop/discounts/sales/' + encodeURIComponent(key)).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      saleBusy = false;
      if (res.status === 404) {
        // Nothing was saved, so nothing left the shelf. The noted sale is taken off the list.
        shelf(ctx, { action: 'drop', saleKey: key });
        saleUnsure = '';
        resetSale();
        saleNote = 'The first free sale was not saved. This is a new one.';
        tell(ctx, 'ok', saleNote);
        return;
      }
      mayLeave = true;
      if (res.ok && res.body && res.body.sale && res.body.sale.status === 'done' && sent) { checkAgain(ctx); return; }
      stopSale(ctx, 'The first free sale could not be checked, so it may be saved. Try again in a moment, or look under Sales first.', 'free');
    });
  }

  /** Staff say the charge the server found is this very sale. Finish that one, and put this one away. */
  function sameSale(ctx) {
    var first = saleTwin && saleTwin.paid;
    if (!first || saleBusy) return;
    var other = miscOpen && !due; // Only the Other charge is done. Items waiting in the cart are another sale.
    function over(more) {
      saleBusy = false;
      if (other && cart.length) { miscDraft = null; miscOpen = false; clearSaleState(); clearCard(); } else resetSale();
      saleNote = 'That sale is done. Nothing was charged this time.' + more;
      tell(ctx, 'ok', saleNote);
    }
    if (!first.hasStock) { over(''); return; }
    saleBusy = true;
    if (ctx.render) ctx.render();
    shelf(ctx, { action: 'finish', saleKey: first.saleKey }).then(function (res) {
      var done = res.ok && res.body && res.body.done;
      if (done) putCounts(res.body.items);
      openSales = openSales.filter(function (sale) { return !done || sale.saleKey !== first.saleKey; });
      deskState = '';
      askOpen = true;
      salesChanged();
      over(done ? owedNote(res.body.queued || []) : ' Its stock did not update. Open Orders and press Update stock on it.');
    });
  }

  /** After the charge, and only when staff ticked it. A card that could not be kept never undoes a sale that was paid. */
  function keepCard(ctx, member, typed) {
    var sorry = ' The card was not saved. ';
    return ctx.api('/v1/payment-methods', { method: 'POST', body: {
      memberId: member.id, methodType: 'card', setAsDefault: false, opaqueData: typed.save.opaqueData, expMonth: typed.save.expMonth, expYear: typed.save.expYear,
    } }).then(function (res) {
      if (res && res.status === 201 && res.body && res.body.persisted) return ' The card is saved for the family.' + (res.body.message ? ' ' + res.body.message : '');
      return sorry + errorText(res, 'Add it on their profile.');
    }, function () { return sorry + 'Add it on their profile.'; });
  }

  /** Something failed in this page mid-sale. Say what is known, and free the register. */
  function saleBroke(ctx, payer, paid) {
    if (!paid && saleFree) {
      return stopSale(ctx, 'Something went wrong, so we do not know yet if this free sale was saved. Tap Finish again. It will not be saved twice.', 'free');
    }
    if (!paid) {
      return stopSale(ctx, onCard(payer)
        ? 'Something went wrong, so we do not know yet if this went through. ' + CHECK_IT
        : 'Something went wrong, so this sale may or may not be saved. Try again. A match will not be recorded twice.', onCard(payer) ? 'charge' : 'cash');
    }
    clearSaleState();
    return stopSale(ctx, 'The sale went through, but this page did not finish. Do not ring it up again. If it is on Orders under Sales to finish, press Update stock.');
  }

  /**
   * Take the money for a live sale. Resolves to { charged, methodLabel, taxCents, reference },
   * or null when nothing was taken or the answer was unclear. Stock moves only after this.
   */
  function takePayment(ctx, input) {
    if (input.free) return freeSale(ctx, input);
    if (input.payer.method === 'preview' || input.quote.totalCents === 0) {
      return Promise.resolve({ charged: false, methodLabel: 'No charge', taxCents: 0, reference: '' });
    }
    var member = input.payer.member;
    if (onCard(input.payer)) return chargeCard(ctx, input, member);
    return recordCash(ctx, input, member);
  }

  function errorText(res, fallback) {
    return (res && res.body && res.body.error && res.body.error.message) || fallback;
  }

  var FREE_EMAIL = {
    sent: ' The family was emailed.',
    no_address: ' This family has no email address on file, so no email was sent.',
    failed: ' The email did not go out. Open the sale under Sales to send it again.',
  };

  /**
   * A sale that comes to $0.00 with discount rules on. No card is called and no payment is recorded. The
   * server saves which discount made each line free, and that is what lets the stock step finish.
   * The same sale sent twice is saved once.
   */
  function freeSale(ctx, input) {
    var disc = input.disc;
    var body = { saleKey: saleKey, locationId: input.locationId, lines: disc.lines, discounts: disc.discounts };
    if (input.payer.member && isUuid(input.payer.member.id)) body.memberId = input.payer.member.id;
    if (disc.promoCode) body.promoCode = disc.promoCode;
    return ctx.api('/v1/pro-shop/discounts/free-sale', { method: 'POST', body: body }).then(function (res) { return res || {}; }, function () { return {}; }).then(function (res) {
      var answer = res.body || {};
      if (res.ok && answer.done) {
        return { charged: false, free: true, methodLabel: 'Free', taxCents: 0, reference: '', offs: offsOf(answer) || [], email: answer.email };
      }
      if (!res.status || res.offline || res.status >= 500) {
        return stopSale(ctx, 'The connection dropped, so we do not know yet if this free sale was saved. Tap Finish again. It will not be saved twice.', 'free');
      }
      if (saleUnsure && (res.status === 401 || res.status === 403)) return stopSale(ctx, errorText(res, '') + ' The first try may still have been saved.', saleUnsure);
      return stopSale(ctx, errorText(res, 'This sale was not finished. Nothing was taken off the shelf.'));
    });
  }

  function chargeCard(ctx, input, member) {
    var typed = input.payer.typed;
    var method = typed ? { id: 'new:' + typed.name, label: typed.name } : input.payer.saved;
    var buyerId = member ? member.id : '';
    if (!saleKey) saleKey = 'pos-' + root.crypto.randomUUID();
    var sale = saleOf(input.kind, buyerId, method.id, input.locationId, input.quote.totalCents + input.taxCents + (input.feeCents || 0));
    var checked = input.payer.checked = input.payer.checked || checkedFor(sale);
    saleTwin = null;
    if (checked) unclearCard = null;
    chargeSent(input.quote.totalCents + input.taxCents + (input.feeCents || 0));
    return ctx.api('/v1/pos/charge', { method: 'POST', body: saleBody(input, {
      checkedInvoice: checked || undefined,
      memberId: buyerId,
      locationId: input.locationId,
      paymentMethodId: typed ? undefined : method.id,
      opaqueData: typed ? typed.opaqueData : undefined,
      card: typed ? typed.card : undefined,
      walkIn: typed && !member ? typed.walkIn : undefined,
      idempotencyKey: saleKey,
    }) }).then(function (res) {
      var body = (res && res.body) || {};
      if (res && res.ok && body.charged) {
        return { charged: true, first: body.duplicate === true, methodLabel: body.methodLabel || method.label, taxCents: body.taxCents == null ? input.taxCents : body.taxCents, feeCents: input.feeCents || 0, reference: body.invoiceNumber || '', paymentRef: body.paymentRef || '', receiptEmail: body.receiptEmail,
          keeping: typed && typed.save && member ? keepCard(ctx, member, typed) : null };
      }
      // The sale number is kept, so trying again cannot charge a second time.
      if (!res || res.offline || body.unconfirmed || res.status >= 500) {
        return stopSale(ctx, 'We do not know yet if this went through. ' + errorText(res, 'The connection dropped.') + ' ' + CHECK_IT, 'charge');
      }
      var code = body.error && body.error.code;
      // The buyer or school changed after a first try that may have been charged. Keep the number, so only a new sale can go on.
      if (code === 'key_in_use') return stopSale(ctx, 'This sale changed after the first try, and that try may have been charged. Nothing was charged this time. Check the first one before you start a new sale.', 'charge');
      if (code === 'earlier_sale_charged' || code === 'earlier_sale_recorded') return earlierSale(ctx, res);
      if (signInProblem(res)) return stopSale(ctx, errorText(res, '') + ' The first try may still have gone through.', saleUnsure);
      chargeSettled(saleKey);
      saleKey = '';
      // A wrong date or code can be fixed in the boxes. A card the bank said no to is taken out of them, and the name stays.
      if (typed && ((code === 'charge_declined' && !body.retype) || saleUnsure)) {
        clearCard();
        if (typed.walkIn) cardForm().fill(typed.walkIn);
      }
      if (code === 'earlier_charge_unclear') {
        stopSale(ctx, errorText(res, ''));
        saleTwin = { invoice: String(body.earlierInvoice || ''), sale: sale, paid: body.earlierPaid || null };
        unclearCard = { invoice: saleTwin.invoice, buyerId: buyerId, paid: !!saleTwin.paid };
        if (ctx.render) ctx.render();
        return null;
      }
      if (res.demo) return stopSale(ctx, 'Sign in to charge a card. Nothing was charged.');
      if (res.ok) return stopSale(ctx, 'Card charges are turned off. Nothing was charged.');
      offerNew = !typed && ['charge_declined', 'card_expired', 'no_saved_method'].indexOf(code) >= 0;
      return stopSale(ctx, errorText(res, 'The card was not charged.'));
    });
  }

  /** Being signed out says nothing about a first try that had no clear answer. */
  function signInProblem(res) { return saleUnsure && (res.status === 401 || res.status === 403); }

  /**
   * A first try under this sale number was paid. Its items are what the family paid for, so
   * its stock is finished here, and the cart is emptied so they are not charged again.
   */
  function earlierSale(ctx, res) {
    var first = saleKey;
    cart = [];
    miscDraft = null;
    miscOpen = false;
    due = null;
    clearSaleState();
    saleBusy = true;
    salesChanged();
    var text = errorText(res, '') + ' Ring up only what was not in the first try.';
    return shelf(ctx, { action: 'finish', saleKey: first }).then(function (stock) {
      deskState = '';
      if (stock.ok && stock.body && stock.body.done) putCounts(stock.body.items);
      return stopSale(ctx, text + (stock.ok && stock.body && stock.body.done ? ' Stock is updated for the first try.' + owedNote(stock.body.queued || [])
        : stock.status === 404 ? ' If it had shop items, check their count in Inventory.'
          : ' Stock did not update for the first try. Open Orders and press Update stock on it.'), 'charged');
    });
  }

  function recordCash(ctx, input, member) {
    var retry = saleUnsure === 'cash';
    if (!saleKey) saleKey = 'pos-' + root.crypto.randomUUID();
    var names = input.lines.map(function (line) { return line.description + (line.qty > 1 ? ' × ' + line.qty : ''); }).join(', ');
    var payload = saleBody(input, {
      method: input.payer.method,
      locationId: input.locationId,
      register: true,
      saleKey: saleKey,
      note: ((input.note ? input.note + ' · ' : '') + names).slice(0, 300),
      // The items are in front of staff, so the same price earlier this week is not a duplicate.
      // After a dropped connection it might be this very sale, so the server checks.
      confirmDuplicate: !retry,
    });
    if (member && isUuid(member.id)) payload.memberId = member.id;
    if (member && cashPayers && cashPayers.memberId === member.id && cashPayers.picked) payload.payerGuardianId = cashPayers.picked;
    return ctx.api('/v1/pos/manual-payment', { method: 'POST', body: payload }).then(function (res) {
      var body = (res && res.body) || {};
      if (res && res.ok && body.persisted) {
        // It is saved either way. Say the amount is right only when the server confirmed it.
        var matched = Number.isInteger(body.taxCents) && body.totalCents === payload.expectedTotalCents;
        return { charged: false, amountUnsure: !matched, methodLabel: METHOD_LABELS[input.payer.method], taxCents: matched ? body.taxCents : input.taxCents, reference: String(body.paymentRef || '').slice(0, 8).toUpperCase(), paymentRef: body.paymentRef || '', receiptEmail: body.receiptEmail };
      }
      if (res && res.status === 409 && body.error && body.error.code === 'possible_duplicate') {
        return stopSale(ctx, 'A matching payment is already recorded, so this one was not recorded again. If that was this sale, start a new sale.', 'cash');
      }
      if (!res || res.offline || res.status >= 500) {
        return stopSale(ctx, 'The connection dropped, so this payment may or may not be recorded. Try again. A match will not be recorded twice.', 'cash');
      }
      var code = body.error && body.error.code;
      if (code === 'earlier_sale_charged' || code === 'earlier_sale_recorded') return earlierSale(ctx, res);
      if (code === 'key_in_use') return stopSale(ctx, 'This sale changed after the first try, and that try was recorded for another buyer or school. Nothing was recorded this time. Check it under Sales before you start a new sale.', 'cash');
      if (code === 'charge_unconfirmed') return stopSale(ctx, errorText(res, ''), 'charge');
      if (signInProblem(res)) return stopSale(ctx, errorText(res, '') + ' The first try may still have been recorded.', saleUnsure);
      if (code === 'choose_payer' && member) {
        cashPayers = { memberId: member.id, choices: (body.error.details && body.error.details.choices) || [], picked: '' };
        return stopSale(ctx, 'Two people pay for this family. Choose who paid, then finish the sale. Nothing was recorded.');
      }
      saleKey = '';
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
    if (!totalCents) return '';
    if (earlierOpen()) return STILL_ASKING;
    if (buyer.kind === 'none') return 'Say who is paying first. Find the student, or tap Walk-in.';
    // Money that is saved without its student cannot be found again on their profile.
    if (buyer.kind === 'member' && !buyerRow(ctx)) return 'This student did not load. Tap Change and find them again.';
    if (!payMethod) return 'Choose how they are paying first.';
    if (payMethod === 'new') return newCardOn(ctx) ? '' : 'New cards are not taken at the register at this school.';
    if (payMethod !== 'card') return '';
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

  /** Only what the server said happened. Nothing is said while receipt emails are off. */
  function receiptText(status) {
    if (status === 'sent') return ' The receipt was emailed.';
    if (status === 'no_email') return ' There is no email on file, so no receipt was sent.';
    if (status === 'bounced') return ' The email on file does not work, so no receipt was sent.';
    if (status === 'part_sent') return ' One parent did not get the receipt email. The CRM tries again tomorrow morning.';
    if (status === 'sending') return ' The receipt email is still going out.';
    return status === 'not_sent' ? ' The receipt email did not go out.' : '';
  }

  function paidNote(ctx, paid, totalCents) {
    if (paid.charged) return (paid.first ? 'The first try went through. ' : '') + ctx.money(totalCents + paid.taxCents + (paid.feeCents || 0)) + ' charged to ' + paid.methodLabel + '.' + receiptText(paid.receiptEmail);
    if (paid.amountUnsure) return 'The ' + paid.methodLabel.toLowerCase() + ' payment was saved, but the saved amount may not be ' + ctx.money(totalCents + paid.taxCents) + '. Ask the owner to check it. Do not ring this sale up again.';
    if (paid.reference) return ctx.money(totalCents + paid.taxCents) + ' ' + paid.methodLabel.toLowerCase() + ' recorded.' + receiptText(paid.receiptEmail);
    if (paid.free) return 'Done. Nothing to pay. The free sale is on record.' + (FREE_EMAIL[paid.email] || '');
    return 'Sale completed with no charge.';
  }

  function shelf(ctx, body) {
    return ctx.api('/v1/pro-shop/sales/stock', { method: 'POST', body: body }).then(function (res) { return res || {}; });
  }

  /** The server has no stock step for sales yet, so nothing was done there. */
  function noShelf(res) {
    return res.status === 404 || !!(res.body && res.body.error && res.body.error.code === 'migration_required');
  }

  /**
   * After the money: take the pieces off the shelf and put what is missing on Orders.
   * Resolves to what to tell staff, with `bad` when they have something to do.
   */
  function finishStock(ctx, sale, lines, short) {
    var body = Object.assign({ action: 'finish' }, sale);
    return shelf(ctx, body).then(function (res) {
      // Safe to send again. The server does this once per sale number.
      return res.ok || (res.status && res.status < 500) ? res : shelf(ctx, body);
    }).then(function (res) {
      deskState = '';
      if (res.ok && res.body && res.body.done) {
        putCounts(res.body.items);
        return { bad: false, note: owedNote(res.body.queued || []) };
      }
      liveKey = '';
      if (!noShelf(res)) {
        return { bad: true, note: ' Stock did not update. Open Orders and press Update stock on this sale. Do not ring this sale up again.' };
      }
      return moveSoldStock(ctx, lines, short, sale.locationId).then(function (failed) {
        return queueOwed(ctx, sale, short).then(function (lost) {
          return {
            bad: failed.length + lost.length > 0,
            note: (failed.length ? ' Stock did not update for ' + failed.join(', ') + '. Correct the count in Inventory. Do not ring this sale up again.' : '') +
              (lost.length ? ' Not saved on Orders: ' + lost.join(', ') + '. Add it there as a special order.' : owedNote(short)),
          };
        });
      });
    });
  }

  function owedNote(rows) {
    if (!rows.length) return '';
    return ' Still to order: ' + rows.map(function (row) {
      return (row.itemName || row.name) + (row.variant ? ' · ' + row.variant : '') + ' × ' + row.qty;
    }).join(', ') + '. See Orders.';
  }

  /** Save what the shelf did not have, one line at a time. Resolves to the names that failed. */
  function queueOwed(ctx, sale, short) {
    var lost = [];
    return short.reduce(function (chain, row) {
      return chain.then(function () {
        return ctx.api('/v1/pro-shop/desk', { method: 'POST', body: {
          locationId: sale.locationId, buyerName: sale.buyerName, itemId: row.itemId, itemName: row.name, variant: row.variant,
          qty: row.qty, kind: row.kind, note: 'Sold with none left at this school.', soldOn: today(),
        } }).then(function (res) { if (!res || !res.ok) lost.push(row.name + ' × ' + row.qty); });
      });
    }, Promise.resolve()).then(function () { return lost; });
  }

  function checkout(ctx) {
    if (saleBusy) return;
    if (locked()) { checkAgain(ctx); return; }
    var lines = cartLines();
    if (!lines.length) {
      toast(ctx, 'bad', 'Add an item first.');
      return;
    }
    var gone = lines.filter(function (line) { return line.gone; })[0];
    if (gone) { stopSale(ctx, gone.name + ' is no longer in the shop. Remove it from the cart first.'); return; }
    var hook = rules(ctx);
    settlePay(ctx);
    var locationId = sellingSchool(ctx);
    var quote = currentQuote(locationId);
    var live = ctx && ctx.live && ctx.api;
    var payer = currentPayer(ctx);
    // With discount rules on: which discount goes on which line, and the server's price when there is one.
    var disc = null;
    if (hook) {
      disc = hook.forSale(ctx, discountShop(ctx));
      if (disc.problem) { stopSale(ctx, disc.problem); return; }
      if (disc.body) quote = { subtotalCents: disc.body.subtotalCents, discountCents: disc.body.discountCents, totalCents: disc.body.priceCents, charged: false };
    }
    if (live) {
      var badCode = promoFor(locationId).problem;
      if (badCode) { stopSale(ctx, badCode + ' Nothing was charged.'); return; }
      var problem = saleProblem(ctx, locationId, quote.totalCents, !(disc && disc.body));
      if (problem) { stopSale(ctx, problem); saleAsk = problem; return; }
    }
    var planned = planSale(books(), locationId, lines);
    if (!planned.ok) { stopSale(ctx, planned.error); return; }
    if (!live) {
      commitBooks(planned.items);
      queueShort(ctx, locationId, planned.short);
      cart = [];
      finishSale(ctx, lines, quote, locationId, null, 'Preview sale. Nothing was charged.' + owedNote(planned.short), payer);
      return;
    }
    var taxCents = disc && disc.body ? disc.body.taxCents : taxOn(quote.totalCents);
    pay(ctx, payer, locationId, quote.totalCents && payer.method !== 'preview' ? quote.totalCents + taxCents : 0, function (now) {
      ringUp(now, payer, lines, quote, taxCents, locationId, planned, disc);
    });
  }

  /** The checked sale: note it, take the money, then move the stock. */
  function ringUp(ctx, payer, lines, quote, taxCents, locationId, planned, disc) {
    // `disc` is set only while discount rules are on. A sale that then comes to $0.00 is a free sale on record.
    var free = !!disc && !quote.totalCents;
    var priced = disc && disc.active ? disc : null;
    saleFree = free;
    if (!saleKey) saleKey = 'pos-' + root.crypto.randomUUID();
    var sale = {
      saleKey: saleKey,
      locationId: locationId,
      buyerName: payer.name,
      method: payer.method === 'preview' || !quote.totalCents ? 'none' : onCard(payer) ? 'card' : payer.method,
      lines: lines.map(function (line) { return { itemId: line.itemId, name: line.name, variant: line.variant, qty: line.qty }; }),
    };
    var settled = null;
    saleBusy = true;
    saleNote = '';
    if (ctx.render) ctx.render();
    // Noted before the money moves, so a sale cut off halfway is listed on Orders.
    shelf(ctx, Object.assign({ action: 'start' }, sale, free ? { free: true } : {})).then(function (res) {
      if (res.status >= 400 && res.status < 500 && !noShelf(res)) {
        return stopSale(ctx, errorText(res, 'This sale could not start.') + (saleUnsure ? '' : ' No payment was taken.'), saleUnsure);
      }
      // A free sale is saved with its stock list. Without that list nothing may be given away.
      if (free && !res.ok) return stopSale(ctx, 'This sale could not start. Nothing was taken off the shelf. Try again.', saleUnsure);
      return takePayment(ctx, {
        kind: 'item',
        payer: payer,
        locationId: locationId,
        quote: quote,
        taxCents: taxCents,
        free: free,
        disc: free ? disc : priced,
        lines: paymentLines(lines, String(locationId).indexOf('goninja') === 0 ? 'gn_retail' : 'retail', priced),
      }).then(function (paid) {
        if (!paid) {
          if (!saleUnsure) {
            saleKey = '';
            shelf(ctx, { action: 'drop', saleKey: sale.saleKey });
            // The server said no. The price and what the student is owed may have changed, so both are asked for again.
            if (disc && root.CrmShopDiscountCart) root.CrmShopDiscountCart.changed();
          }
          return null;
        }
        // The money is settled. Empty the cart now so nothing after this can sell it again.
        settled = paid;
        if (priced && !paid.offs) paid.offs = offsOf(disc.body) || [];
        cart = [];
        return finishStock(ctx, sale, lines, planned.short).then(function (stock) {
          paid.stockFailed = stock.bad;
          finishSale(ctx, lines, quote, locationId, paid, paidNote(ctx, paid, quote.totalCents) + stock.note, payer);
        });
      });
    }).catch(function () { saleBroke(ctx, payer, settled); });
  }

  /** "YM, YL" as a list, without blanks or repeats. */
  function commaList(id) {
    var seen = {};
    return readValue(id).split(',').map(function (part) { return part.replace(/\s+/g, ' ').trim(); }).filter(function (part) {
      var key = part.toLowerCase();
      if (!key || seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  /** A row for each size in each color. */
  function newSizes() {
    var sizes = commaList('pos-item-sizes');
    var colors = commaList('pos-item-colors');
    var out = [];
    (colors.length ? colors : ['']).forEach(function (color) {
      (sizes.length ? sizes : ['']).forEach(function (size) {
        if (color || size) out.push(Object.assign({ label: [color, size].filter(Boolean).join(', ') }, size ? { size: size } : {}, color ? { color: color } : {}));
      });
    });
    return out;
  }

  /** The item form, checked. Null after a message when something is wrong. */
  function readItemForm(ctx) {
    function stop(text) { toast(ctx, 'bad', text); return null; }
    var category = readValue('pos-item-category');
    var form = {
      name: readValue('pos-item-name').trim(),
      description: readValue('pos-item-description').trim(),
      brand: readValue('pos-item-brand'),
      category: category === KEEP_CATEGORY ? '' : category,
      photoUrl: readValue('pos-item-photo').trim(),
      price: readValue('pos-item-price').trim(),
      cost: readValue('pos-item-cost').trim(),
      low: readValue('pos-item-low').trim(),
    };
    form.priceCents = dollarsToCents(form.price);
    form.costCents = dollarsToCents(form.cost);
    if (!form.name) return stop('A name is required.');
    if (form.photoUrl && !/^https?:\/\//i.test(form.photoUrl)) return stop('A photo must be a web address that starts with https://.');
    if (form.price ? form.priceCents == null : itemForm.mode !== 'card') return stop('Enter a price in dollars.');
    if (form.cost && form.costCents == null) return stop('Enter a cost in dollars, or leave it blank.');
    if (form.low && !/^\d{1,4}$/.test(form.low)) return stop('Low at must be a whole number.');
    return form;
  }

  function saveItem(ctx) {
    if (!itemForm || itemForm.busy) return;
    var form = readItemForm(ctx);
    if (!form) return;
    var f = itemForm;
    var sizes = f.mode === 'row' ? [] : newSizes();
    var live = ctx && ctx.live && ctx.api;
    var path = '/v1/shop/inventory';
    var body;
    if (f.mode === 'card' || sizes.length) {
      path += '/group';
      body = { ids: f.ids || [], shared: {}, sizes: sizes };
      // Only what was changed, so a price or picture set on one size stays.
      if (form.name !== f.name) body.shared.name = form.name;
      if (form.description && form.description !== f.description) body.shared.description = form.description;
      if (form.brand && form.brand !== f.brand) body.shared.brand = form.brand;
      if (form.category && form.category !== f.category) body.shared.category = form.category;
      if (form.photoUrl && form.photoUrl !== f.photoUrl) body.shared.photoUrl = form.photoUrl;
      if (form.price && form.price !== f.priceDollars) body.shared.priceCents = form.priceCents;
      if (form.cost && form.cost !== f.costDollars) body.shared.costCents = form.costCents;
      if (form.low && form.low !== String(f.lowStockAt)) body.shared.lowStockAt = Number(form.low);
      if (f.mode === 'new') Object.assign(body.shared, { brand: form.brand || 'lvlup', category: form.category || 'Apparel', priceCents: form.priceCents });
      // Rows stay on one card after a rename only when they share a category.
      if (body.shared.name && !body.shared.category) body.shared.category = f.category;
      if (f.mode === 'new' && readValue('pos-item-sku').trim()) { toast(ctx, 'bad', 'Leave SKU blank when you add several sizes. Each one gets its own.'); return; }
      var taken = f.mode === 'card' ? sizes.filter(function (size) { return f.labels.indexOf(root.CrmShopGroups.labelKey(size.label)) >= 0; }) : [];
      if (taken.length) { toast(ctx, 'bad', 'This product already has ' + taken.map(function (size) { return size.label; }).join(', ') + '.'); return; }
      if (f.mixedPrices && sizes.length) {
        var newPrice = readValue('pos-item-new-price').trim();
        var newCents = dollarsToCents(newPrice);
        if (newPrice ? newCents == null : body.shared.priceCents == null) { toast(ctx, 'bad', 'Enter the price for the new sizes. The sizes here have different prices.'); return; }
        if (newPrice) sizes.forEach(function (size) { size.priceCents = newCents; });
      }
      if (!sizes.length && !Object.keys(body.shared).length) { toast(ctx, 'bad', 'Nothing was changed.'); return; }
    } else {
      body = {
        name: form.name, brand: form.brand || 'lvlup', category: form.category || f.category || 'Apparel', priceCents: form.priceCents,
        lowStockAt: form.low === '' ? 5 : Number(form.low), description: form.description || f.description || form.name,
        fulfillmentModes: f.fulfillmentModes || ['studio_pickup'],
      };
      if (form.photoUrl) body.photoUrl = form.photoUrl;
      if (form.cost) body.costCents = form.costCents;
      if (f.mode === 'row') {
        body.id = f.id;
        var label = readValue('pos-item-size').trim();
        var color = readValue('pos-item-color').trim();
        var rank = readValue('pos-item-rank').trim();
        var group = readValue('pos-item-group').trim();
        if (group !== (f.productGroup || '')) body.productGroup = group;
        if (label !== f.size || color !== f.color || rank !== f.rank) {
          // A color by name is part of what staff and families choose. A #code is only the swatch.
          var named = color && color.charAt(0) !== '#' ? color : '';
          var first = Object.assign({}, label === f.size && typeof f.variants[0] === 'object' ? f.variants[0] : {}, { label: [named, sizeText({ label: label, colorName: named })].filter(Boolean).join(', ') || rank || color });
          if (label !== f.size) first.size = label;
          delete first.color;
          delete first.colorName;
          if (color) first.color = color;
          first.rank = rank;
          body.variants = (first.label ? [first] : []).concat((f.variants || []).slice(1));
        }
      } else {
        var sku = readValue('pos-item-sku').trim();
        if (sku) body.sku = sanitizeSku(sku);
      }
    }
    if (!live) { saveSample(ctx, f, body, sizes); return; }
    f.busy = true;
    if (ctx.render) ctx.render();
    ctx.api(path, { method: 'POST', body: body }).then(function (res) {
      f.busy = false;
      var rows = res && res.ok && res.body && (res.body.items || (res.body.item && [res.body.item]));
      if (!rows) { toast(ctx, 'bad', errorText(res, 'Not saved. Check the connection and try again.')); return; }
      putItems(rows.map(normalizeLive));
      if (itemForm === f) itemForm = null;
      toast(ctx, 'ok', sizes.length ? 'Saved. Add the count for each new size with Adjust stock.' : 'Saved.');
    });
  }

  /** The same save for the sample shop, on this device only. */
  function saveSample(ctx, f, body, sizes) {
    var change = body.shared || body;
    var ids = f.ids || (f.id ? [f.id] : []);
    putItems(ids.map(function (id) { return Object.assign({}, findItem(id), change); }));
    var base = Object.assign({ brand: f.brand, category: f.category, description: f.description, costCents: null, lowStockAt: 5, name: f.name, priceCents: (findItem(ids[0]) || {}).priceCents }, change);
    var added = sizes.length ? sizes.map(function (size) { return [size]; }) : (f.mode === 'new' ? [[]] : []);
    putItems(added.map(function (variants, index) {
      return Object.assign({}, base, variants[0] && variants[0].priceCents != null ? { priceCents: variants[0].priceCents } : {}, { id: 'pos-' + Date.now() + '-' + index, sku: sanitizeSku(base.name) + (index ? '-' + (index + 1) : ''), variants: variants, stockQty: 0, locations: [] });
    }));
    itemForm = null;
    toast(ctx, 'ok', 'Saved on this register only.');
  }

  /** Hidden items stay in Inventory with their counts, and leave the register and the member shop. */
  function setHidden(ctx, id, show) {
    if (!(ctx.live && ctx.api)) {
      putItems([Object.assign({}, findItem(id), { active: show })]);
      if (ctx.render) ctx.render();
      return;
    }
    ctx.api('/v1/shop/inventory/group', { method: 'POST', body: { ids: [id], shared: { active: show } } }).then(function (res) {
      if (!(res && res.ok && res.body && Array.isArray(res.body.items))) { toast(ctx, 'bad', errorText(res, 'Not saved. Check the connection and try again.')); return; }
      putItems(res.body.items.map(normalizeLive));
      toast(ctx, 'ok', show ? 'Back on the register.' : 'Hidden from the register. Find it under Hidden.');
    });
  }

  /** What two or more sizes have in common, or blank. */
  function common(rows, read) {
    var first = read(rows[0]);
    return rows.every(function (row) { return read(row) === first; }) ? first : '';
  }

  function openItemForm(form) {
    itemForm = Object.assign({ fresh: true }, form);
    adjustForm = null;
    view = 'inventory';
  }

  function dollars(cents) {
    return cents == null || cents === '' ? '' : (cents / 100).toFixed(2);
  }

  function saveAdjust(ctx) {
    var f = adjustForm;
    var item = f && findItem(f.itemId);
    if (!item || f.busy) return;
    var reason = readValue('pos-adj-reason') || 'received';
    var raw = readValue('pos-adj-qty').trim();
    var number = Number(raw);
    var body = { itemId: item.id, locationId: readValue('pos-adj-school'), reason: reason, note: readValue('pos-adj-note').trim() };
    if (!body.locationId) { toast(ctx, 'bad', 'Choose a school.'); return; }
    if (!/^[+-]?\d+$/.test(raw)) { toast(ctx, 'bad', 'Enter a whole number.'); return; }
    if (reason === 'adjust') body.delta = number;
    else if (reason === 'count') body.counted = number;
    else body.qty = number;
    if (reason === 'transfer') {
      body.toLocationId = readValue('pos-adj-to');
      if (!body.toLocationId) { toast(ctx, 'bad', 'Choose the school it is moving to.'); return; }
    }
    if (!(ctx && ctx.live && ctx.api)) {
      var applied = applyStockMove(item, body);
      if (!applied.ok) { toast(ctx, 'bad', applied.error); return; }
      putCounts([{ itemId: item.id, stockQty: applied.stockQty, locations: applied.locations }]);
      adjustForm = null;
      toast(ctx, 'ok', applied.skipped ? 'That item is not counted.' : 'Stock updated.');
      return;
    }
    f.busy = true;
    if (ctx.render) ctx.render();
    ctx.api('/v1/shop/inventory/adjust', { method: 'POST', body: body }).then(function (res) {
      f.busy = false;
      if (res && res.ok && res.body && res.body.persisted) {
        putCounts([{ itemId: item.id, stockQty: res.body.stockQty, locations: res.body.locations }]);
        if (adjustForm === f) adjustForm = null;
        toast(ctx, 'ok', 'Stock updated.');
        return;
      }
      // An unclear answer may have been saved. Read the counts again before staff retry.
      if (!res || res.offline || res.status >= 500) {
        liveKey = '';
        toast(ctx, 'bad', 'The connection dropped. Check the count below before you save it again.');
        return;
      }
      toast(ctx, 'bad', res.ok ? 'This item has no count yet. Use Set the count to first.' : errorText(res, 'Stock was not changed.'));
    });
  }

  function onInput(event) {
    var id = event && event.target ? String(event.target.id || '') : '';
    if (id.indexOf('pos-da-') === 0) return root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.onInput(event.target) : false;
    if (id.indexOf('pos-up-') === 0) return root.CrmUpgradePromoAdmin ? root.CrmUpgradePromoAdmin.onInput(event.target) : false;
    if (id.indexOf('pos-dc-') === 0) return root.CrmShopDiscountCart ? root.CrmShopDiscountCart.onInput(event.target) : false;
    if (id.indexOf('pos-adp-') === 0) return root.CrmAdpOrders && root.CrmAdpOrders.onInput ? root.CrmAdpOrders.onInput(event.target) : false;
    if (view === 'sales' && root.CrmSalesDesk && event && event.target) return root.CrmSalesDesk.onInput(event.target);
    if (cardForm() && cardForm().onInput(event)) return false;
    if (id === 'pos-q') { productQuery = event.target.value; shown = PAGE_SIZE; return true; }
    if (id === 'pos-member-q') { memberQuery = event.target.value; return true; }
    if (id === 'pos-inv-q') { invQuery = event.target.value; shown = PAGE_SIZE; return true; }
    // The rest of the stock form follows these two.
    if (id === 'pos-adj-school' || id === 'pos-adj-reason') return true;
    if (id === 'pos-promo' && waiting()) return true;
    if (id === 'pos-promo') { promoCode = event.target.value; dropTwin(); return true; }
    if (id === 'pos-item-photo') {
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
      setDeskStatus(lastCtx, [event.target.getAttribute('data-id')], event.target.value);
      return true;
    }
    return false;
  }

  /** Somebody else pays, so the last person's card and way to pay are gone. */
  function payFor(who) {
    buyer = who;
    // Asked again for each student picked, so an order handed over a minute ago is not still named.
    appOwed = {};
    finding = false;
    memberQuery = '';
    payMethod = '';
    payPicked = false;
    clearSaved();
    clearCard();
    offerNew = false;
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('pos-') !== 0) return false;
    settlePay(ctx);
    if (act.indexOf('pos-card-') === 0) return cardForm() ? cardForm().handle(act, el, ctx) : false;
    if (act.indexOf('pos-sales-') === 0) return root.CrmSalesDesk ? root.CrmSalesDesk.handle(act, el, ctx, salesShop(ctx)) : false;
    if (act.indexOf('pos-da-') === 0) return root.CrmShopDiscountAdmin ? root.CrmShopDiscountAdmin.handle(act, el, adminCtx(ctx)) : false;
    if (act.indexOf('pos-up-') === 0) return root.CrmUpgradePromoAdmin ? root.CrmUpgradePromoAdmin.handle(act, el, ctx) : false;
    if (act.indexOf('pos-dc-') === 0) {
      var discounts = saleBusy ? null : rules(ctx);
      return discounts ? discounts.handle(act, el, ctx, discountShop(ctx)) : true;
    }
    if (act.indexOf('pos-adp-') === 0) return root.CrmAdpOrders ? root.CrmAdpOrders.handle(act, el, ctx) : false;
    if (act === 'pos-retry') { clearLoadError(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-tab') {
      var nextTab = el.getAttribute('data-tab');
      view = nextTab === 'inventory' || nextTab === 'fulfillment' || nextTab === 'sales' ? nextTab : 'register';
      itemForm = null;
      adjustForm = null;
      orderForm = null;
      shown = PAGE_SIZE;
      deskState = '';
      deskSelected = {};
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-more') { shown += PAGE_SIZE; if (ctx && ctx.render) ctx.render(); return true; }
    if (saleBusy && ['pos-school', 'pos-pay', 'pos-guest', 'pos-member', 'pos-add', 'pos-remove', 'pos-saved', 'pos-payer', 'pos-misc', 'pos-find', 'pos-new-sale', 'pos-custom'].indexOf(act) >= 0) return true;
    // While a try has no answer the buyer, the way to pay, the school, and the items stay as they were sent.
    if (locked() && ['pos-school', 'pos-pay', 'pos-guest', 'pos-member', 'pos-add', 'pos-remove', 'pos-saved', 'pos-saved-retry', 'pos-payer', 'pos-misc', 'pos-find', 'pos-sizes', 'pos-custom'].indexOf(act) >= 0) return true;
    if (['pos-school', 'pos-pay', 'pos-guest', 'pos-member', 'pos-add', 'pos-remove', 'pos-saved', 'pos-misc'].indexOf(act) >= 0) dropTwin();
    // Another buyer or school is another sale. The payment the register was opened for is then not this one.
    if (due && ['pos-school', 'pos-guest', 'pos-member', 'pos-misc', 'pos-new-sale'].indexOf(act) >= 0) { due = null; miscDraft = null; miscOpen = act === 'pos-misc'; }
    // "Choose how they are paying first." is over as soon as something is chosen.
    if (saleAsk && ['pos-school', 'pos-pay', 'pos-guest', 'pos-member', 'pos-saved', 'pos-saved-retry'].indexOf(act) >= 0) { if (saleNote === saleAsk) saleNote = ''; saleAsk = ''; }
    if (act === 'pos-earlier-close') { earlier = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-same-sale') { sameSale(ctx); return true; }
    if (act === 'pos-new-sale' && locked() && !mayLeave && ctx && ctx.live && ctx.api && saleKey) { lookBeforeLeaving(ctx); return true; }
    // The last one was looked up, so this may go on from an answer that never came. A charge still on its way may not.
    if (act === 'pos-new-sale') { if (locked()) askOpen = true; saleUnsure = ''; resetSale(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-resume') { askResume = false; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-saved') { savedId = el.getAttribute('data-id') || ''; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-payer') { if (cashPayers) cashPayers.picked = el.getAttribute('data-id') || ''; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-saved-retry') { clearSaved(); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-school') {
      var nextSchool = el.getAttribute('data-id') || '';
      var lastSchool = sellingSchool(ctx);
      // The cards, the tax, and the stock are the school's, so another school is another sale. Picking the first one is not.
      if (lastSchool && nextSchool !== lastSchool) resetSale();
      saleSchool = nextSchool;
      miscDraft = null;
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-pay') {
      payMethod = el.getAttribute('data-id') || '';
      payPicked = !!payMethod;
      if (offerNew) { offerNew = false; saleNote = ''; }
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-find') {
      finding = !finding;
      memberQuery = '';
      if (ctx && ctx.render) ctx.render();
      var box = finding && typeof document !== 'undefined' ? document.getElementById('pos-member-q') : null;
      if (box && box.focus) box.focus();
      return true;
    }
    if (act === 'pos-guest') { payFor({ kind: 'guest', id: '' }); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-member') { payFor({ kind: 'member', id: el.getAttribute('data-id') || '' }); buyerRow(ctx); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-cart-open' || act === 'pos-cart-close') { cartOpen = act === 'pos-cart-open'; finding = false; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-sizes') { sizesFor = sizesFor === el.getAttribute('data-id') ? '' : el.getAttribute('data-id'); noneLeft = ''; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-add') {
      var id = el.getAttribute('data-id');
      var card = cards(books().filter(function (row) { return row.active !== false; }), sellingSchool(ctx)).filter(function (row) { return row.id === id; })[0];
      if (!card) return true;
      var key = el.getAttribute('data-key');
      var option = card.options.length === 1 ? card.options[0] : card.options.filter(function (row) { return row.key === key; })[0];
      var here = option ? findItem(option.itemId) : null;
      if (!option || (left(here, sellingSchool(ctx)) === 0 && el.getAttribute('data-order') !== '1')) {
        // No size picked yet, or none left. Show it, and add nothing.
        sizesFor = card.id;
        noneLeft = option ? option.key : '';
        if (ctx && ctx.render) ctx.render();
        return true;
      }
      if (receipt) { receipt = null; saleNote = ''; cartOpen = false; }
      // A line with a discount stays as it is. One more of the same item is a line of its own.
      var existing = cart.filter(function (line) { return line.itemId === option.itemId && line.variant === option.variant && !line.discount; })[0];
      if (existing) existing.qty += 1;
      else cart.push({ itemId: option.itemId, variant: option.variant, qty: 1 });
      sizesFor = '';
      noneLeft = '';
      addedAt = Date.now();
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-custom') { openCustom(ctx); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-picks') { picksOpen = !picksOpen; return true; }
    if (act === 'pos-custom-prices') { pricesOpen = !pricesOpen; return true; }
    if (act === 'pos-remove') {
      cart.splice(Number(el.getAttribute('data-index')), 1);
      addedAt = 0;
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-checkout') { checkout(ctx); return true; }
    if (act === 'pos-misc') { miscOpen = !miscOpen; if (miscOpen && receipt) { receipt = null; saleNote = ''; } cartOpen = miscOpen || (cartOpen && cart.length > 0); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-misc-save') { saveMisc(ctx); return true; }
    if (act === 'pos-desk-school') { deskSchool = el.getAttribute('data-id') || 'all'; deskSelected = {}; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-filter') { deskFilter = el.getAttribute('data-id') || 'open'; deskSelected = {}; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-check') {
      var cid = el.getAttribute('data-id');
      deskSelected[cid] = !deskSelected[cid];
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-desk-bulk') {
      var ids = pickedOrders(ctx).map(function (line) { return line.id; });
      if (!ids.length) { toast(ctx, 'bad', 'Select a line first.'); return true; }
      var status = readValue('pos-desk-bulk') || 'ordered';
      setDeskStatus(ctx, ids, status);
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-desk-undo') { setDeskStatus(ctx, [el.getAttribute('data-id')], 'undo'); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-step') { setDeskStatus(ctx, [el.getAttribute('data-id')], el.getAttribute('data-to')); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-ask-close') { if (!deskBusy) deskAsk = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-refund') { if (!deskBusy) refundAppLine(ctx, el.getAttribute('data-id')); if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-desk-moneyback') {
      var backId = el.getAttribute('data-id');
      var backLine = known(backId);
      if (!deskBusy && deskAsk && deskAsk.id === backId && moneyIsBack(backLine)) setDeskStatus(ctx, [backId], 'canceled', { afterRefund: backLine.appOrder.paymentRef });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-desk-norefund') {
      var askId = el.getAttribute('data-id');
      if (deskBusy || !deskAsk || deskAsk.id !== askId) return true;
      if (!deskAsk.why) { deskAsk.why = true; if (ctx && ctx.render) ctx.render(); return true; }
      var why = readValue('pos-desk-why').trim();
      deskAsk.note = why;
      if (!why) toast(ctx, 'bad', 'Say why there is no refund.');
      else if (cardForm() && cardForm().holds(why)) toast(ctx, 'bad', 'Take the card number out of the reason. Nothing was changed.');
      else setDeskStatus(ctx, [askId], 'canceled', { note: why.slice(0, 200) });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-desk-retry') { deskState = ''; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-sale-finish') { settleSale(ctx, el.getAttribute('data-id'), 'finish'); return true; }
    if (act === 'pos-sale-drop') {
      var key = el.getAttribute('data-id');
      if (dropKey === key) settleSale(ctx, key, 'drop');
      else { dropKey = key; if (ctx && ctx.render) ctx.render(); }
      return true;
    }
    if (act === 'pos-order') {
      orderForm = { fresh: true, key: 'order-' + root.crypto.randomUUID(), school: sellingSchool(ctx) };
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-order-cancel') { orderForm = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-order-save') { saveOrder(ctx); return true; }
    if (act === 'pos-inv-filter') { invFilter = el.getAttribute('data-id') || 'all'; shown = PAGE_SIZE; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-new') {
      openItemForm({ mode: 'new', name: '', brand: 'lvlup', category: 'Apparel', lowStockAt: 5, priceDollars: '', costDollars: '', description: '', photoUrl: '' });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-edit') {
      var edit = findItem(el.getAttribute('data-id'));
      if (!edit) return true;
      var first = (edit.variants || [])[0];
      openItemForm({
        mode: 'row', id: edit.id, name: edit.name, brand: edit.brand, category: edit.category, description: edit.description || '',
        photoUrl: photoSrc(edit), priceDollars: dollars(edit.priceCents), costDollars: dollars(edit.costCents), lowStockAt: edit.lowStockAt,
        title: variantLabel(first), size: sizeText(first), color: (first && (first.colorName || first.color)) || '', rank: (first && first.rank) || '',
        variants: edit.variants || [], productGroup: edit.productGroup || '', fulfillmentModes: edit.fulfillmentModes,
      });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-edit-card') {
      var product = cards(books(), '').filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (!product) return true;
      openItemForm({
        mode: 'card', ids: product.rows.map(function (row) { return row.id; }), name: product.name, category: product.category,
        labels: product.options.map(function (option) { return root.CrmShopGroups.labelKey(option.variant); }),
        brand: common(product.rows, function (row) { return row.brand; }),
        description: common(product.rows, function (row) { return row.description || ''; }),
        photoUrl: common(product.rows, photoSrc),
        priceDollars: dollars(common(product.rows, function (row) { return row.priceCents; })),
        mixedPrices: product.rows.some(function (row) { return row.priceCents !== product.rows[0].priceCents; }),
        costDollars: dollars(common(product.rows, function (row) { return row.costCents; })),
        lowStockAt: common(product.rows, function (row) { return row.lowStockAt; }),
      });
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-hide') { setHidden(ctx, el.getAttribute('data-id'), el.getAttribute('data-on') === '1'); return true; }
    if (act === 'pos-item-cancel') { itemForm = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-item-save') { saveItem(ctx); return true; }
    if (act === 'pos-adjust') {
      adjustForm = { fresh: true, itemId: el.getAttribute('data-id'), school: sellingSchool(ctx) };
      itemForm = null;
      view = 'inventory';
      if (ctx && ctx.render) ctx.render();
      return true;
    }
    if (act === 'pos-adj-cancel') { adjustForm = null; if (ctx && ctx.render) ctx.render(); return true; }
    if (act === 'pos-adj-save') { saveAdjust(ctx); return true; }
    return false;
  }

  function ownsHash(hash) {
    return hash === '#pos' || hash === '#register' || hash === '#inventory' || hash === '#fulfillment';
  }

  function openHash(hash) {
    deskState = '';
    deskSelected = {};
    if (hash === '#inventory') view = 'inventory';
    else if (hash === '#fulfillment') view = 'fulfillment';
    else { view = 'register'; arrive(); }
    return true;
  }

  function openTab(next) {
    deskState = '';
    deskSelected = {};
    if (next === 'inventory' || next === 'fulfillment' || next === 'sales') view = next;
    else { view = 'register'; arrive(); }
  }

  /** The server takes no more than this on one line. A number this long is a typing mistake, or a card number. */
  var MOST_CENTS = 500000;

  function saveMisc(ctx) {
    if (saleBusy) return;
    if (locked()) { checkAgain(ctx); return; }
    var draft = miscDraft = due ? {
      total: 0, desc: due.desc, amount: due.fixed ? (due.cents / 100).toFixed(2) : readValue('pos-misc-amt').trim(),
      locationId: sellingSchool(ctx), cat: '', note: '', taxable: false,
    } : {
      total: 0,
      desc: readValue('pos-misc-desc').trim(),
      amount: readValue('pos-misc-amt').trim(),
      locationId: readValue('pos-misc-school') || sellingSchool(ctx),
      cat: readValue('pos-misc-cat'),
      note: readValue('pos-misc-note').trim(),
      taxable: isChecked('pos-misc-tax'),
    };
    settlePay(ctx);
    var cents = dollarsToCents(draft.amount);
    if (cardForm() && [draft.desc, draft.note, draft.amount].some(cardForm().holds)) { stopSale(ctx, 'Take the card number out of the ' + (cardForm().holds(draft.amount) ? 'amount' : 'description and the note') + '. Type it only in the Card number box.'); return; }
    if (!draft.desc) { stopSale(ctx, 'Add a description.'); return; }
    if (cents == null || cents <= 0) { stopSale(ctx, 'Enter an amount.'); return; }
    if (cents > MOST_CENTS) { stopSale(ctx, 'That is over $5,000. Check the amount. Nothing was charged.'); return; }
    var quote = quoteCart([{ priceCents: cents, qty: 1 }], null);
    var lines = [{ name: draft.desc, variant: draft.cat ? (MISC_CATS.filter(function (row) { return row[0] === draft.cat; })[0] || ['', ''])[1] : '', qty: 1, priceCents: cents }];
    var payer = currentPayer(ctx);
    var taking = due;
    var feeCents = dueFee();
    var settled = null;
    function done(ctx, paid, note) {
      settled = paid;
      due = null;
      miscOpen = false;
      miscDraft = null;
      finishSale(ctx, lines, quote, draft.locationId, paid, (draft.note ? draft.note + ' ' : '') + note, payer);
    }
    if (!(ctx && ctx.live && ctx.api)) { done(ctx, null, 'Nothing was charged.'); return; }
    var problem = taking && payMethod === 'preview' ? (ctx.mayCash === false ? 'Choose a card.' : 'Choose cash, check, or card on file.') : saleProblem(ctx, draft.locationId, cents, draft.taxable);
    if (problem) { stopSale(ctx, problem); saleAsk = problem; return; }
    var taxCents = draft.taxable && payMethod !== 'preview' ? taxOn(cents) : 0;
    // Show the full total and the card, then charge on the next tap.
    if (payMethod === 'card' || payMethod === 'new') {
      if (payMethod === 'new' && !cardForm().check()) { stopSale(ctx, 'Check the card first. Nothing was charged.'); return; }
      var total = cents + taxCents + feeCents;
      var agreed = payCard().id + '|' + total;
      draft.total = total;
      if (miscAgreed !== agreed) {
        miscAgreed = agreed;
        saleNote = '';
        if (ctx.render) ctx.render();
        return;
      }
    }
    pay(ctx, payer, draft.locationId, payMethod === 'preview' ? 0 : cents + taxCents + feeCents, function (ctx) {
      saleBusy = true;
      saleNote = '';
      if (ctx.render) ctx.render();
      takePayment(ctx, {
        kind: 'misc',
        payer: payer,
        locationId: draft.locationId,
        quote: quote,
        note: draft.note,
        taxCents: taxCents,
        feeCents: feeCents,
        due: taking ? taking.id : null,
        lines: paymentLines(lines, taking ? taking.category : miscRevenue(draft.cat, draft.locationId)),
      }).then(function (paid) {
        if (paid) done(ctx, paid, paidNote(ctx, paid, cents));
      }).catch(function () { saleBroke(ctx, payer, settled); });
    });
  }

  /**
   * Open the register to take one payment: { id, title, desc, cents, fixed, category, locationId, memberId, who }.
   * `id` is what the server is told it is for. Tuition also has cardFeeCents and bankFeeCents.
   */
  function startDue(what) {
    if (!startCharge(what.memberId, what.locationId)) return;
    due = what;
    buyer = what.memberId ? named(what.memberId, what.who) : { kind: 'guest', id: '' };
  }

  /** Open the register on a member, ready to charge their saved card. */
  function startCharge(memberId, locationId) {
    if (saleBusy || saleUnsure) {
      toast(lastCtx, 'bad', saleBusy ? 'A sale is still being saved. Wait for it to finish, then tap Charge again.'
        : 'The last sale is not settled. Check it or start a new sale, then tap Charge again.');
      return false;
    }
    resetSale();
    view = 'register';
    buyer = { kind: 'member', id: memberId };
    saleSchool = locationId || '';
    miscOpen = true;
    cartOpen = true;
    // staff.js opens the register's page right after this. That is this visit, not a new one.
    filledIn = true;
    drawnFor = null;
    return true;
  }

  root.CrmPosDesk = {
    page: page,
    handle: handle,
    ownsHash: ownsHash,
    openHash: openHash,
    openTab: openTab,
    startCharge: startCharge,
    startDue: startDue,
    pull: pull,
    clearLoadError: clearLoadError,
    onInput: onInput,
    reset: reset,
    resetSale: function () { return resetSale(); },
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
