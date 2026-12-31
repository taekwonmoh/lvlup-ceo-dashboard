/* Fictional sandbox studio. Every name is a Sample. Nothing here is a real member. */
(function (root) {
  root.CRM_PREVIEW = {
    apiDefault: 'https://lvlup-crm-api.mike-moh.workers.dev',
    schools: [
      { id: 'waunakee', name: 'Waunakee', brand: 'LVLUP', city: 'Waunakee, WI', partyBrand: 'lvlup' },
      { id: 'eastmad', name: 'East Madison', brand: 'LVLUP', city: 'Madison, WI 53718', partyBrand: 'lvlup' },
      { id: 'verona', name: 'Verona', brand: 'LVLUP', city: 'Verona, WI', partyBrand: 'lvlup' },
      { id: 'deforest', name: 'DeForest', brand: 'LVLUP', city: 'DeForest, WI', partyBrand: 'lvlup' },
      { id: 'goninjaW', name: 'Go Ninja Waunakee', brand: 'Go Ninja', city: 'Waunakee, WI', partyBrand: 'goninja' },
      { id: 'goninjaV', name: 'Go Ninja Verona', brand: 'Go Ninja', city: 'Verona, WI', partyBrand: 'goninja' },
    ],
    family: [
      { id: 'riley', first: 'Riley', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 10, belt: 'Yellow', beltRank: 'color', rankId: 'yellow', beltSystem: 'taekwondo', rankKey: 'yellow', stripes: 2, stripesNeed: 3, classes: 18, classesNeed: 24, school: 'waunakee', plan: 'Core', planId: 'core', planCents: 20900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', registrationBlocks: ['past_due'], membershipStartedOn: '2024-09-03', lastPromotionOn: '2025-06-16', note: 'Riley likes the left side of the mat.' },
      { id: 'avery', first: 'Avery', last: 'Sample', role: 'student', program: 'Go Ninja', programCode: 'goninja', age: 8, belt: 'White', beltRank: 'all', rankId: 'white', beltSystem: 'goninja', rankKey: 'gn_white', stripes: 1, stripesNeed: 2, classes: 6, classesNeed: 12, school: 'goninjaW', plan: 'Movement', planId: 'movement', planCents: 8900, status: 'active', tag: 'Active', soldBy: 'Sam Preview', card: 'ok', membershipStartedOn: '2025-01-08', lastPromotionOn: '2025-01-08', note: 'Avery is working on the first balance drill.' },
      { id: 'parker', first: 'Parker', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'mini_tiger', age: 4, belt: 'White', beltRank: 'color', rankId: 'white', beltSystem: 'mini_tigers', rankKey: '', stripes: 0, stripesNeed: 2, classes: 4, classesNeed: 12, school: 'eastmad', plan: 'Mini Tigers 1X', planId: 'mini-1x', planCents: 11900, status: 'active', tag: 'Active', soldBy: 'Sam Preview', card: 'ok', membershipStartedOn: '2026-02-05', lastPromotionOn: '2026-02-05', note: 'Parker is in Mini Tigers at East Madison. The plan is one class a week.' },
      { id: 'jordan', first: 'Jordan', last: 'Sample', role: 'parent', program: 'Parent', belt: 'Guardian', beltRank: 'none', stripes: 0, stripesNeed: 0, classes: 0, classesNeed: 0, school: 'waunakee', plan: 'Family account', planId: 'family', planCents: 0, status: 'active', tag: 'Parent', soldBy: 'Alex Sample', card: 'ok', note: 'Jordan pays the family draft.' },
    ],
    rosterExtra: [
      { id: 'quinn', first: 'Quinn', last: 'Sample', familyLast: '', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 11, belt: 'Green', beltRank: 'color', rankId: 'green', beltSystem: 'taekwondo', rankKey: 'green_recommended', stripes: 1, stripesNeed: 3, classes: 20, classesNeed: 24, school: 'deforest', plan: 'Core', planId: 'core', planCents: 19900, status: 'active', tag: 'Card', soldBy: 'Alex Sample', card: 'expired', registrationBlocks: ['no_payment_method'], membershipStartedOn: '2023-11-02', lastPromotionOn: '2026-06-16', note: 'The card on file expired. Update it before the next draft. Sample row with no family last name, so a {family_last} preview holds Quinn out.' },
      { id: 'casey', first: 'Casey', last: 'Sample', role: 'lead', program: 'Taekwondo', programCode: 'tiger', age: 6, belt: 'New', beltRank: 'color', rankId: 'white', beltSystem: 'tigers', rankKey: 'turtle', stripes: 0, stripesNeed: 1, classes: 1, classesNeed: 8, school: 'waunakee', plan: 'Trial', planId: 'trial', planCents: 0, status: 'lead', tag: 'Trial', soldBy: 'Sam Preview', card: 'ok', note: 'Came in for a trial. Waiting on the full Tigers class.' },
      { id: 'blake', first: 'Blake', last: 'Sample', familyLast: 'Chen', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 11, belt: 'Green', beltRank: 'color', rankId: 'green', beltSystem: 'taekwondo', rankKey: 'green_recommended', stripes: 2, stripesNeed: 3, classes: 14, classesNeed: 24, school: 'verona', plan: 'Core', planId: 'core', planCents: 20900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2025-04-02', lastPromotionOn: '2026-06-01', note: 'Blake trains at Verona. Sample blended family: member last name Sample, family last name Chen.' },
      { id: 'morgan', first: 'Morgan', last: 'Sample', role: 'student', program: 'Go Ninja', programCode: 'goninja', age: 7, belt: 'White', beltRank: 'all', rankId: 'white', beltSystem: 'goninja', rankKey: 'gn_white', stripes: 1, stripesNeed: 2, classes: 5, classesNeed: 12, school: 'goninjaV', plan: 'Movement', planId: 'movement', planCents: 8900, status: 'active', tag: 'Active', soldBy: 'Sam Preview', card: 'ok', membershipStartedOn: '2025-08-12', lastPromotionOn: '2025-08-12', note: 'Morgan trains at Go Ninja Verona.' },
      { id: 'skyler', first: 'Skyler', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 18, belt: '1st Degree Black Belt', beltRank: 'black', rankId: 'bb1', beltSystem: 'taekwondo', rankKey: 'bb1', stripes: 1, stripesNeed: 4, classes: 36, classesNeed: 36, school: 'verona', plan: 'Core', planId: 'core', planCents: 22400, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2019-03-01', lastPromotionOn: '2026-01-15', note: 'Skyler is ready to test. Belt testing is included with tuition.' },
      { id: 'devon', first: 'Devon', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 15, belt: 'Red/Black', beltRank: 'black', rankId: 'red_black', beltSystem: 'taekwondo', rankKey: 'red_black', stripes: 1, stripesNeed: 4, classes: 20, classesNeed: 32, school: 'waunakee', plan: 'Core', planId: 'core', planCents: 20900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2024-06-01', lastPromotionOn: '2025-08-01', note: 'Devon is a Red/Black belt at Waunakee.', membershipHold: { status: 'active', startOn: '2026-12-15', endOn: '2027-01-12', indefinite: false, reason: 'Family trip', billingMode: 'keep_day_prorate' } },
      { id: 'sloane', first: 'Sloane', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 17, belt: '2nd Degree Black Belt', beltRank: 'black', rankId: 'bb2', beltSystem: 'taekwondo', rankKey: 'bb2', stripes: 0, stripesNeed: 0, classes: 40, classesNeed: 70, school: 'eastmad', plan: 'Legacy', planId: 'legacy', planCents: 34900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2018-01-10', lastPromotionOn: '2023-03-01', note: 'Sloane is a 2nd degree at East Madison.' },
      { id: 'kai', first: 'Kai', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 19, belt: '3rd Degree Black Belt', beltRank: 'black', rankId: 'bb3', beltSystem: 'taekwondo', rankKey: 'bb3', stripes: 0, stripesNeed: 0, classes: 48, classesNeed: 80, school: 'waunakee', plan: 'Legacy', planId: 'legacy', planCents: 34900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2016-04-12', lastPromotionOn: '2022-06-01', note: 'Kai is a 3rd degree sample student at Waunakee.' },
      { id: 'reed', first: 'Reed', last: 'Sample', role: 'student', program: 'Taekwondo', programCode: 'songahm', age: 28, belt: '5th Degree Black Belt', beltRank: 'black', rankId: 'bb5', beltSystem: 'taekwondo', rankKey: 'bb5', stripes: 0, stripesNeed: 0, classes: 60, classesNeed: 90, school: 'waunakee', plan: 'Legacy', planId: 'legacy', planCents: 34900, status: 'active', tag: 'Active', soldBy: 'Alex Sample', card: 'ok', membershipStartedOn: '2012-09-01', lastPromotionOn: '2020-03-01', note: 'Reed is a 5th degree sample student at Waunakee.' },
    ],
    tiers: [
      { id: 'core', name: 'Core', cents: 20900, blurb: 'Regular classes on the current belt path.' },
      { id: 'tiger', name: 'Tiger Leaders', cents: 24900, sample: true, blurb: 'Placeholder add-on for the Tiger class. The dollar amount is a sample price, not a live rate.' },
      { id: 'adp', name: 'ADP', cents: 27900, sample: true, blurb: 'Athlete Development placeholder. The dollar amount is a sample price, not a live rate.' },
      { id: 'legacy', name: 'Legacy', cents: 34900, blurb: 'Legacy classes, and Athlete Development classes are included.' },
    ],
    // Member storefront catalog. Mirrors the real #178 catalog read shape
    // (GET /v1/shop/catalog → presentCatalogItem): id, sku, brand, category,
    // priceCents, photoUrl, fulfillmentModes (+ derived pickup / shipToHome),
    // variants, stockStatus ('in'|'low'|'out'|null = not tracked), available.
    // The seven member categories match MEMBER_CATEGORIES in gymdesk-shop-import.ts.
    // 'digital' is a preview-only mode for gift cards (the live catalog only maps
    // studio_pickup / ship_to_home). Nothing here charges.
    catalog: [
      { id: 'cat-dobok', sku: 'uniform-dobok', name: 'Student Uniform (Dobok)', brand: 'shared', category: 'Uniforms', description: 'White V-neck training uniform with the school patch. The everyday class uniform.', priceCents: 5500, photoUrl: product('Dobok', '#1e3a8a'), variants: ['YS', 'YM', 'YL', 'AS', 'AM', 'AL'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-vneck', sku: 'uniform-pullover', name: 'Pullover Top (Extra)', brand: 'lvlup', category: 'Uniforms', description: 'A spare pullover uniform top for busy weeks between washes.', priceCents: 3200, photoUrl: product('Pullover', '#1d4ed8'), variants: ['YS', 'YM', 'YL', 'AS', 'AM'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'low' },
      { id: 'cat-hoodie', sku: 'lvlup-hoodie', name: 'LVLUP Hoodie', brand: 'lvlup', category: 'Apparel', description: 'A warm LVLUP hoodie for outside the mat. Print-on-demand, so no size runs out.', priceCents: 4500, photoUrl: product('Hoodie', '#0f172a'), variants: ['YS', 'YM', 'YL', 'AS', 'AM', 'AL'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: null },
      { id: 'cat-tee', sku: 'lvlup-tee', name: 'LVLUP Team Tee', brand: 'lvlup', category: 'Apparel', description: 'Soft cotton team tee for demos and events.', priceCents: 2200, photoUrl: product('Team Tee', '#2563eb'), variants: ['YS', 'YM', 'YL', 'AS', 'AM', 'AL'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-socks', sku: 'goninja-grip-socks', name: 'Go Ninja Grip Socks', brand: 'goninja', category: 'Apparel', description: 'Grip socks for Go Ninja training on the obstacle floor.', priceCents: 1200, photoUrl: product('Grip Socks', '#7c3aed'), variants: ['XS', 'S', 'M', 'L'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-bo', sku: 'bo-staff', name: 'Bo Staff', brand: 'shared', category: 'Weapons', description: 'A tapered hardwood bo staff for forms practice.', priceCents: 3500, photoUrl: product('Bo Staff', '#7c4a2d'), variants: ['4 foot', '5 foot', '6 foot'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-num', sku: 'training-chux', name: 'Foam Training Chux', brand: 'shared', category: 'Weapons', description: 'Soft foam practice chux for new weapon students.', priceCents: 1800, photoUrl: product('Foam Chux', '#b45309'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'out' },
      { id: 'cat-sparring', sku: 'sparring-kit', name: 'Sparring Gear Kit', brand: 'shared', category: 'Training & Sparring', description: 'Headgear, hand and foot gear sold as one matched kit.', priceCents: 8900, photoUrl: product('Sparring Kit', '#dc2626'), variants: ['Child', 'Youth', 'Adult'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'low' },
      { id: 'cat-mitts', sku: 'focus-mitts', name: 'Focus Mitts (Pair)', brand: 'shared', category: 'Training & Sparring', description: 'A pair of target mitts for partner drills at home.', priceCents: 2900, photoUrl: product('Focus Mitts', '#b91c1c'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-bag', sku: 'mesh-gear-bag', name: 'Mesh Gear Bag', brand: 'shared', category: 'Gear Bags', description: 'Ventilated mesh bag that fits a full sparring kit.', priceCents: 2600, photoUrl: product('Gear Bag', '#0f766e'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-pack', sku: 'lvlup-backpack', name: 'LVLUP Backpack', brand: 'lvlup', category: 'Gear Bags', description: 'Everyday backpack with a padded uniform sleeve.', priceCents: 4200, photoUrl: product('Backpack', '#115e59'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-bottle', sku: 'water-bottle', name: 'Team Water Bottle', brand: 'shared', category: 'Accessories & Gifts', description: 'Insulated steel bottle with the team mark.', priceCents: 1900, photoUrl: product('Water Bottle', '#0ea5e9'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-patch', sku: 'patch-pack', name: 'Belt Stripe Patch Pack', brand: 'shared', category: 'Accessories & Gifts', description: 'Replacement stripe patches for the belt display.', priceCents: 900, photoUrl: product('Patch Pack', '#0284c7'), variants: ['One size'], fulfillmentModes: ['studio_pickup', 'ship_to_home'], stockStatus: 'in' },
      { id: 'cat-gift25', sku: 'giftcard-25', name: 'Gift Card · $25', brand: 'shared', category: 'Gift Cards', description: 'Emailed gift card, good for classes, events, lessons, or the shop.', priceCents: 2500, photoUrl: product('Gift Card', '#2c4bff'), variants: [], fulfillmentModes: ['digital'], stockStatus: null },
      { id: 'cat-gift50', sku: 'giftcard-50', name: 'Gift Card · $50', brand: 'shared', category: 'Gift Cards', description: 'Emailed gift card, good for classes, events, lessons, or the shop.', priceCents: 5000, photoUrl: product('Gift Card', '#2c4bff'), variants: [], fulfillmentModes: ['digital'], stockStatus: null },
    ],
    shippingCents: 800,
    packages: [
      { id: 'ninja', brand: 'goninja', name: 'Ninja party', cents: 18900, detail: '90 minutes · up to 12 kids' },
      { id: 'ninja-plus', brand: 'goninja', name: 'Ninja party plus cake table', cents: 22900, detail: '90 minutes · cake table included' },
      { id: 'lvlup', brand: 'lvlup', name: 'Martial arts party', cents: 21900, detail: '90 minutes · up to 16 kids' },
      { id: 'lvlup-plus', brand: 'lvlup', name: 'Martial arts party plus cake table', cents: 25900, detail: '90 minutes · cake table included' },
    ],
    partyTimes: [
      { id: '11:00', label: '11:00 AM' },
      { id: '13:30', label: '1:30 PM' },
      { id: '15:30', label: '3:30 PM' },
    ],
    receipts: [
      { id: 'r1', on: '2026-11-10', label: 'Core tuition', cents: 20900 },
      { id: 'r2', on: '2026-10-13', label: 'Core tuition', cents: 20900 },
    ],
    creditCents: 2500,
    nextDraftOn: '2026-12-08',
    templates: [
      { id: 'remind', name: 'Class reminder', body: 'See you at class. Please arrive a few minutes early.' },
      { id: 'ready', name: 'Pickup ready', body: 'Your Pro Shop order is ready at the front desk.' },
      { id: 'trial', name: 'Trial thanks', body: 'Thanks for coming in. Reply here if you want to book another class.' },
    ],
    emailCodes: [
      { code: 'booking_confirmation', name: 'Booking confirmation' },
      { code: 'class_reminder', name: 'Class reminder' },
      { code: 'receipt', name: 'Receipt' },
      { code: 'failed_payment', name: 'Failed payment' },
      { code: 'new_member_staff_alert', name: 'New member staff alert' },
    ],
    financials: {
      collectedCents: 1930000,
      lastMonthCents: 1810000,
      scheduledCents: 2460000,
      pastDueCents: 19900,
      categories: [
        { name: 'Tuition', cents: 1462000 },
        { name: 'Events', cents: 210000 },
        { name: 'Parties', cents: 160000 },
        { name: 'Pro Shop', cents: 98000 },
      ],
      soldBy: [
        { name: 'Alex Sample', memberships: 6, cents: 420000 },
        { name: 'Sam Preview', memberships: 3, cents: 180000 },
      ],
    },
    tuitionNote: 'Belt testing is included with tuition.',
    referralCard: {
      code: 'SAMPLE8K',
      shareUrl: 'https://lvlupma.com/book?ref=SAMPLE8K',
      earned: 1,
      pending: 1,
      applied: 1,
      friends: [
        { name: 'Parker Sample', status: 'Lead' },
        { name: 'Casey Sample', status: 'Referral bonus month pending' },
      ],
    },
    referrers: [
      { memberId: 'mem-jordan', name: 'Jordan Sample', school: 'waunakee' },
      { memberId: 'mem-riley', name: 'Riley Sample', school: 'waunakee' },
      { memberId: 'mem-alex', name: 'Alex Sample', school: 'verona' },
      { memberId: 'mem-sam', name: 'Sam Preview', school: 'eastmad' },
      { memberId: 'mem-avery', name: 'Avery Sample', school: 'goninjaW' },
      { memberId: 'mem-morgan', name: 'Morgan Sample', school: 'deforest' },
    ],
    referrals: [
      { id: 'ref-jordan-parker', school: 'waunakee', referrer: 'Jordan Sample', friend: 'Parker Sample', code: 'SAMPLE8K', status: 'lead', reward: 'none', createdOn: '2026-11-04' },
      { id: 'ref-riley-casey', school: 'waunakee', referrer: 'Riley Sample', friend: 'Casey Sample', code: 'SAMPLE9R', status: 'confirmed', reward: 'pending', createdOn: '2026-11-12' },
      { id: 'ref-riley-quinn', school: 'waunakee', referrer: 'Riley Sample', friend: 'Quinn Sample', code: 'SAMPLE9R', status: 'rewarded', reward: 'applied', createdOn: '2026-11-18' },
      { id: 'ref-alex-blake', school: 'verona', referrer: 'Alex Sample', friend: 'Blake Sample', code: 'SAMPLE2V', status: 'trial', reward: 'none', createdOn: '2026-11-08' },
      { id: 'ref-sam-skye', school: 'eastmad', referrer: 'Sam Preview', friend: 'Skye Sample', code: 'SAMPLE3E', status: 'signed_up', reward: 'none', createdOn: '2026-11-15' },
      { id: 'ref-avery-remy', school: 'goninjaW', referrer: 'Avery Sample', friend: 'Remy Sample', code: 'SAMPLE4G', status: 'first_class', reward: 'none', createdOn: '2026-11-20' },
      { id: 'ref-morgan-sage', school: 'deforest', referrer: 'Morgan Sample', friend: 'Sage Sample', code: 'SAMPLE5D', status: 'rejected', reward: 'reversed', createdOn: '2026-11-06' },
      { id: 'ref-noor-drew', school: 'goninjaV', referrer: 'Noor Sample', friend: 'Drew Sample', code: 'SAMPLE6N', status: 'expired', reward: 'none', createdOn: '2026-11-02' },
    ],
  };

  function mark(letter, fill) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="48" fill="' + fill + '"/><text x="48" y="62" text-anchor="middle" font-family="Outfit,sans-serif" font-size="42" font-weight="700" fill="#ffffff">' + letter + '</text></svg>';
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }
  function scene(label, fill) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="' + fill + '"/><rect x="36" y="36" width="180" height="12" rx="6" fill="#ffffff"/><text x="36" y="220" font-family="Outfit,sans-serif" font-size="42" font-weight="700" fill="#ffffff">' + label + '</text></svg>';
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }
  // A clean product tile stand-in for a real GymDesk catalog photo. Fictional art
  // only — the live catalog carries each item's real photo_url (#178).
  function product(label, fill) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + fill + '"/><stop offset="1" stop-color="#0b1220"/></linearGradient></defs>' +
      '<rect width="320" height="240" fill="url(#g)"/>' +
      '<circle cx="160" cy="100" r="58" fill="#ffffff" opacity="0.14"/>' +
      '<rect x="128" y="68" width="64" height="64" rx="16" fill="#ffffff" opacity="0.92"/>' +
      '<rect x="146" y="86" width="28" height="28" rx="8" fill="' + fill + '"/>' +
      '<text x="160" y="206" text-anchor="middle" font-family="Outfit,sans-serif" font-size="21" font-weight="700" fill="#ffffff">' + label + '</text></svg>';
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }
  var fills = { riley: '#2563eb', avery: '#1e40af', jordan: '#64748b', quinn: '#0f172a', casey: '#94a3b8', blake: '#0f766e', parker: '#b45309', morgan: '#7c3aed', skyler: '#be123c', kai: '#111827', reed: '#1f2937', sloane: '#0f172a' };
  root.CRM_PREVIEW.family.concat(root.CRM_PREVIEW.rosterExtra).forEach(function (row) {
    row.minor = row.role !== 'parent';
    if (row.familyLast == null) row.familyLast = row.last || '';
    row.avatarUrl = mark(String(row.first || '?').slice(0, 1), fills[row.id] || '#2563eb');
  });
  root.CRM_PREVIEW.memberPhotos = [
    { id: 'photo-riley-class', memberId: 'riley', first: 'Riley', last: 'Sample', school: 'waunakee', caption: 'Class practice', context: 'class', status: 'pending', minor: true, consent: false, featured: false, imageUrl: scene('Class practice', '#2563eb') },
    { id: 'photo-avery-camp', memberId: 'avery', first: 'Avery', last: 'Sample', school: 'goninjaW', caption: 'Camp day', context: 'event', status: 'approved', minor: true, consent: true, featured: false, imageUrl: scene('Camp day', '#1e40af') },
    { id: 'photo-quinn-test', memberId: 'quinn', first: 'Quinn', last: 'Sample', school: 'deforest', caption: 'Belt test', context: 'belt_test', status: 'pending', minor: true, consent: false, featured: false, imageUrl: scene('Belt test', '#0f172a') },
  ];
  root.CRM_PREVIEW.journey = {
    riley: [
      { id: 'ms-riley-start', type: 'start', date: '2024-09-03', title: 'Started at Waunakee', result: '', location: 'Waunakee' },
      { id: 'ms-riley-rank', type: 'rank_promotion', date: '2025-06-16', title: 'Yellow belt', result: '', location: 'Waunakee' },
      { id: 'ms-riley-test', type: 'belt_test', date: '2025-06-16', title: 'Belt test', result: 'Passed', location: 'Waunakee', photoId: 'photo-riley-class' },
    ],
    avery: [
      { id: 'ms-avery-start', type: 'start', date: '2025-01-08', title: 'Started at Go Ninja Waunakee', result: '', location: 'Go Ninja Waunakee' },
      { id: 'ms-avery-event', type: 'event', date: '2026-07-14', title: 'Summer camp', result: '', location: 'Go Ninja Waunakee', photoId: 'photo-avery-camp' },
    ],
    quinn: [
      { id: 'ms-quinn-start', type: 'start', date: '2023-11-02', title: 'Started at DeForest', result: '', location: 'DeForest' },
    ],
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
