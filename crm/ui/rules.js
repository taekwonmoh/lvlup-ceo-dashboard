/* Shared preview rules. No network. No card numbers. No phone numbers. */
(function (root) {
  var VIMEO = 'https://player.vimeo.com/video/76979871?badge=0&autopause=0&player_id=0&texttrack=false';
  var PICKUP = ['ordered', 'ready_for_pickup', 'picked_up'];
  var SHIP = ['ordered', 'packed', 'shipped', 'delivered'];

  function addDays(iso, days) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function chicagoToday(now) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now || new Date());
    } catch (err) {
      return (now || new Date()).toISOString().slice(0, 10);
    }
  }

  function mondayOf(iso) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    var day = dt.getUTCDay();
    var delta = day === 0 ? -6 : 1 - day;
    dt.setUTCDate(dt.getUTCDate() + delta);
    return dt.toISOString().slice(0, 10);
  }

  function nextWeekday(iso, weekday) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    var day = dt.getUTCDay();
    var delta = (weekday - day + 7) % 7;
    dt.setUTCDate(dt.getUTCDate() + delta);
    return dt.toISOString().slice(0, 10);
  }

  function prettyDate(iso) {
    var parts = String(iso || '').slice(0, 10).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    if (isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
  }

  function prettyTime(hhmm) {
    var raw = String(hhmm || '');
    if (!raw) return 'Time not set';
    if (/[ap]m/i.test(raw)) return raw;
    var bits = raw.split(':');
    var h = Number(bits[0]);
    var min = bits[1] || '00';
    var suffix = h >= 12 ? 'PM' : 'AM';
    var hour = h % 12 || 12;
    return hour + ':' + min + ' ' + suffix;
  }

  /** Life skill on a date. Dates live in ui/cycles.js. */
  function cycleTheme(iso) {
    return root.CrmCycles.theme(iso);
  }

  function nextFulfillmentStatus(method, status) {
    var flow = method === 'studio_pickup' ? PICKUP : SHIP;
    var index = flow.indexOf(status);
    if (index < 0 || index >= flow.length - 1) return null;
    return flow[index + 1];
  }

  function actionLabel(status) {
    var labels = {
      ready_for_pickup: 'Mark Ready',
      picked_up: 'Handed to Family',
      packed: 'Mark Packed',
      shipped: 'Mark Shipped',
      delivered: 'Mark Delivered',
    };
    return labels[status] || 'Update';
  }

  function orderStatusLabel(order, names) {
    names = names || {};
    if (order.fulfillmentMethod === 'studio_pickup') {
      var place = names[order.pickupLocationId] || 'the studio';
      if (order.fulfillmentStatus === 'ready_for_pickup') return 'Ready for pickup at ' + place;
      if (order.fulfillmentStatus === 'picked_up') return 'Picked up at ' + place;
      return 'Ordered for pickup at ' + place;
    }
    if (order.fulfillmentStatus === 'packed') return 'Packed';
    if (order.fulfillmentStatus === 'shipped') return order.trackingNumber ? 'Shipped · ' + order.trackingNumber : 'Shipped';
    if (order.fulfillmentStatus === 'delivered') return 'Delivered';
    return 'Ordered';
  }

  function classFits(person, cls) {
    if (!person || person.role === 'parent') return false;
    if (cls && cls.status === 'cancelled') return false;
    if (person.school && cls && cls.locationId && person.school !== cls.locationId) return false;
    if (cls && Array.isArray(cls.eligibleMemberIds) && person.id && cls.eligibleMemberIds.indexOf(person.id) < 0) return false;
    if (root.CrmScheduler && cls && cls.originId) return root.CrmScheduler.memberCanSee(person, cls);
    if (person.program === 'Go Ninja') return cls.program === 'Go Ninja';
    if (cls.program !== 'Taekwondo') return false;
    if (cls.belts === 'black' && person.beltRank !== 'black') return false;
    return true;
  }

  function seatsLeft(cls, bookings) {
    var extra = (bookings || []).filter(function (row) {
      return row.classId === cls.id && row.status === 'booked';
    }).length;
    return cls.capacity - cls.booked - extra;
  }

  function claimPartySlot(booked, request) {
    var key = request.locationId + '|' + request.date + '|' + request.time;
    var taken = (booked || []).some(function (row) {
      return row.locationId + '|' + row.date + '|' + row.time === key && row.status !== 'cancelled';
    });
    if (taken) return { ok: false, reason: 'That time is already booked. Pick another time.' };
    return { ok: true, key: key };
  }

  var CLASS_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var CLASS_LEAD = {
    waunakee: 'Alex Sample',
    eastmad: 'Sam Preview',
    verona: 'Alex Sample',
    deforest: 'Sam Preview',
    goninjaW: 'Alex Sample',
    goninjaV: 'Sam Preview',
  };

  function minutesOf(hhmm) {
    var bits = String(hhmm || '0:00').split(':');
    return Number(bits[0]) * 60 + Number(bits[1] || 0);
  }

  function hhmm(total) {
    var h = Math.floor(total / 60);
    var m = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  }

  function weekdayOf(iso) {
    return new Date(String(iso) + 'T12:00:00Z').getUTCDay();
  }

  /** Open window in minutes, or null when that school is closed. */
  function schoolOpen(locationId, iso) {
    var day = weekdayOf(iso);
    if (day === 0) return null;
    if (day >= 1 && day <= 4) return { start: 14 * 60, end: 20 * 60 + 30 };
    if (day === 5) return locationId === 'waunakee' ? { start: 15 * 60, end: 19 * 60 + 30 } : null;
    if (day === 6) return locationId === 'deforest' ? null : { start: 9 * 60, end: 13 * 60 };
    return null;
  }

  function classBlocks(locationId, iso) {
    var day = weekdayOf(iso);
    var ninja = String(locationId).indexOf('goninja') === 0;
    if (ninja) {
      if (day === 6) {
        return [
          { start: 9 * 60, dur: 45, title: 'Little Ninjas', belts: 'all', capacity: 12, booked: 7 },
          { start: 9 * 60 + 45, dur: 50, title: 'Junior Ninjas', belts: 'all', capacity: 14, booked: 9 },
          { start: 10 * 60 + 45, dur: 55, title: 'Obstacle Ninjas', belts: 'all', capacity: 12, booked: 6 },
          { start: 12 * 60, dur: 50, title: 'Open gym', belts: 'all', capacity: 16, booked: 4 },
        ];
      }
      return [
        { start: 14 * 60, dur: 45, title: 'Little Ninjas', belts: 'all', capacity: 12, booked: 8 },
        { start: 15 * 60, dur: 50, title: 'Junior Ninjas', belts: 'all', capacity: 14, booked: 10 },
        { start: 16 * 60, dur: 55, title: 'Obstacle Ninjas', belts: 'all', capacity: 12, booked: 7 },
        { start: 17 * 60, dur: 60, title: 'Ninja training', belts: 'all', capacity: 16, booked: 11 },
        { start: 18 * 60 + 15, dur: 60, title: 'Open gym', belts: 'all', capacity: 18, booked: 6 },
        { start: 19 * 60 + 15, dur: 60, title: 'Advanced ninjas', belts: 'all', capacity: 12, booked: 5 },
      ];
    }
    if (day === 5) {
      return [
        { start: 15 * 60, dur: 45, title: 'Tigers', belts: 'color', capacity: 16, booked: 16 },
        { start: 15 * 60 + 45, dur: 50, title: 'Beginners', belts: 'color', capacity: 20, booked: 14 },
        { start: 16 * 60 + 35, dur: 55, title: 'Intermediate', belts: 'color', capacity: 18, booked: 11 },
        { start: 17 * 60 + 30, dur: 60, title: 'Adult class', belts: 'all', capacity: 14, booked: 6 },
        { start: 18 * 60 + 30, dur: 60, title: 'Forms', belts: 'color', capacity: 16, booked: 8 },
      ];
    }
    if (day === 6) {
      return [
        { start: 9 * 60, dur: 45, title: 'Mini Tigers', belts: 'color', capacity: 12, booked: 8 },
        { start: 9 * 60 + 45, dur: 50, title: 'Tigers', belts: 'color', capacity: 16, booked: 11 },
        { start: 10 * 60 + 35, dur: 55, title: 'Beginners', belts: 'color', capacity: 20, booked: 13 },
        { start: 11 * 60 + 30, dur: 60, title: 'Family class', belts: 'all', capacity: 20, booked: 7 },
      ];
    }
    return [
      { start: 14 * 60, dur: 45, title: 'Mini Tigers', belts: 'color', capacity: 12, booked: 9 },
      { start: 14 * 60 + 45, dur: 45, title: 'Tigers', belts: 'color', capacity: 16, booked: locationId === 'waunakee' ? 16 : 12 },
      { start: 15 * 60 + 30, dur: 50, title: 'Beginners', belts: 'color', capacity: 20, booked: 15 },
      { start: 16 * 60 + 20, dur: 55, title: 'Intermediate', belts: 'color', capacity: 18, booked: 12 },
      { start: 17 * 60 + 15, dur: 60, title: 'Black belt class', belts: 'black', capacity: 12, booked: 5 },
      { start: 18 * 60 + 15, dur: 60, title: 'Adult class', belts: 'all', capacity: 14, booked: 7 },
      { start: 19 * 60 + 15, dur: 60, title: 'Forms', belts: 'color', capacity: 16, booked: 9 },
    ];
  }

  function classesForWeek(monday) {
    if (root.CrmScheduler && root.CrmScheduler.weekClasses) return root.CrmScheduler.weekClasses(monday);
    var out = [];
    var offset;
    for (offset = 0; offset < 7; offset++) {
      var date = addDays(monday, offset);
      CLASS_SCHOOLS.forEach(function (locationId) {
        var window = schoolOpen(locationId, date);
        if (!window) return;
        var program = String(locationId).indexOf('goninja') === 0 ? 'Go Ninja' : 'Taekwondo';
        classBlocks(locationId, date).forEach(function (block) {
          var end = block.start + block.dur;
          if (block.start < window.start || end > window.end) return;
          out.push({
            id: locationId + '-' + date + '-' + hhmm(block.start),
            date: date,
            time: hhmm(block.start),
            dur: block.dur,
            title: block.title,
            program: program,
            belts: block.belts,
            locationId: locationId,
            capacity: block.capacity,
            booked: block.booked,
            instructor: CLASS_LEAD[locationId] || 'Alex Sample',
          });
        });
      });
    }
    return out;
  }

  function videosFor(person, theme) {
    if (!person || person.role === 'parent') return [];
    if (person.program === 'Go Ninja') {
      return [
        { id: 'move', title: theme + ' movement', meta: person.belt + ' belt · sample' },
        { id: 'balance', title: theme + ' balance', meta: person.belt + ' belt · sample' },
      ];
    }
    return [
      { id: 'form', title: person.belt + ' form · ' + theme, meta: 'Practice at home' },
      { id: 'kick', title: person.belt + ' kicks · ' + theme, meta: 'Practice at home' },
      { id: 'step', title: person.belt + ' one-step · ' + theme, meta: 'Practice at home' },
    ];
  }

  var EVENT_LABELS = {
    summer_camp: 'Summer Camp',
    pno: "Parents' Night Out",
    belt_test: 'Belt test',
    clinic: 'Clinic',
    tournament: 'Tournament',
    party: 'Party',
    seminar: 'Seminar',
    other: 'Other',
  };

  // Create/edit dropdown. Other is last. Seminar stays a stored kind, not a new chip.
  var STAFF_EVENT_TYPES = [
    'Summer Camp',
    "Parents' Night Out",
    'Belt test',
    'Clinic',
    'Tournament',
    'Party',
    'Other',
  ];

  var EVENT_ART = {
    summer_camp: 'art-camp',
    pno: 'art-pno',
    belt_test: 'art-test',
    clinic: 'art-clinic',
    tournament: 'art-tournament',
    party: 'art-party',
    seminar: 'art-seminar',
    other: 'art-other',
  };

  function isGoNinjaLocation(locationId) {
    return locationId === 'goninjaW' || locationId === 'goninjaV';
  }

  function normalizeEventType(value) {
    var text = String(value || '').toLowerCase().replace(/['’]/g, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (text === 'camp' || text === 'summer camp' || text === 'summercamp') return 'summer_camp';
    if (text === 'pno' || text === 'parents night out' || text === 'parents night') return 'pno';
    if (text === 'belt test' || text === 'belttest') return 'belt_test';
    if (text === 'clinic') return 'clinic';
    if (text === 'tournament') return 'tournament';
    if (text === 'party') return 'party';
    if (text === 'seminar') return 'seminar';
    if (text === 'other') return 'other';
    return 'other';
  }

  function eventTypeLabel(value) {
    return EVENT_LABELS[normalizeEventType(value)] || 'Other';
  }

  function eventArtClass(value) {
    return EVENT_ART[normalizeEventType(value)] || 'art-other';
  }

  function defaultShowInLvlupMemberPortal(locationId, eventType) {
    var kind = normalizeEventType(eventType);
    return isGoNinjaLocation(locationId) && (kind === 'summer_camp' || kind === 'pno');
  }

  function visibleToBrands(locationId, show) {
    if (isGoNinjaLocation(locationId)) return show ? ['goninja', 'lvlup'] : ['goninja'];
    return ['lvlup'];
  }

  function isCrossBrandLvlupOffer(event) {
    return !!(event && isGoNinjaLocation(event.locationId) && event.showInLvlupMemberPortal === true);
  }

  function decorateEvent(raw) {
    var eventType = normalizeEventType(raw.type || raw.eventType);
    var show = raw.showInLvlupMemberPortal == null
      ? defaultShowInLvlupMemberPortal(raw.locationId, eventType)
      : raw.showInLvlupMemberPortal === true;
    var endDate = raw.endDate || raw.date;
    var brand = isGoNinjaLocation(raw.locationId) ? 'goninja' : 'lvlup';
    var programs = Array.isArray(raw.eligiblePrograms) ? raw.eligiblePrograms.filter(function (id) {
      return EVENT_PROGRAMS.indexOf(id) >= 0;
    }) : [];
    var waiverDefault = eventType === 'summer_camp' || eventType === 'pno' || eventType === 'tournament';
    var slug = raw.slug || slugifyEvent(raw.title, raw.date);
    return {
      id: raw.id,
      title: raw.title,
      type: EVENT_LABELS[eventType],
      eventType: eventType,
      date: raw.date,
      endDate: endDate,
      time: raw.time,
      locationId: raw.locationId,
      brand: brand,
      blurb: raw.blurb || '',
      showInLvlupMemberPortal: show,
      visibleToBrands: visibleToBrands(raw.locationId, show),
      allSchools: raw.allSchools === true || raw.all_schools === true || !raw.locationId,
      capacity: raw.capacity || 16,
      registered: raw.registered || 0,
      photo: safeEventPhoto(raw.photo || raw.banner || ''),
      published: true,
      memberPriceCents: eventType === 'belt_test' ? 0 : (raw.memberPriceCents || 0),
      nonMemberPriceCents: eventType === 'belt_test' ? 0 : (raw.nonMemberPriceCents || 0),
      slug: slug,
      publicUrl: publicEventUrl(brand, slug),
      audience: raw.audience === 'members' ? 'members' : 'public',
      eligiblePrograms: programs,
      waiverRequired: raw.waiverRequired == null ? waiverDefault : raw.waiverRequired === true,
      registrationOpensOn: raw.registrationOpensOn || '2026-11-01',
      registrationClosesOn: raw.registrationClosesOn || endDate,
      promoCode: raw.promoCode != null ? String(raw.promoCode || '').toUpperCase() : (eventType === 'summer_camp' ? 'CAMP10' : ''),
      waitlist: raw.waitlist || 0,
    };
  }

  function studioEvents() {
    return assignPublicLinks([
      { id: 'gnw-summer-camp', title: 'Summer Camp', type: 'Summer Camp', date: '2027-06-14', endDate: '2027-06-18', time: '09:00', locationId: 'goninjaW', blurb: 'Half day and full day at Go Ninja Waunakee. Ages 5 to 12. Sample week.', capacity: 24, registered: 6, memberPriceCents: 14900, nonMemberPriceCents: 17900, photo: '../../images/event-banners/summer-camp.svg' },
      { id: 'gnv-summer-camp', title: 'Summer Camp', type: 'Summer Camp', date: '2027-06-21', endDate: '2027-06-25', time: '09:00', locationId: 'goninjaV', blurb: 'Half day and full day at Go Ninja Verona. Ages 5 to 12. Sample week.', capacity: 20, registered: 4, memberPriceCents: 14900, nonMemberPriceCents: 17900, photo: '../../images/event-banners/summer-camp.svg' },
      { id: 'gnw-pno', title: "Parents' Night Out", type: "Parents' Night Out", date: '2026-12-11', time: '18:00', locationId: 'goninjaW', blurb: 'Friday evening at Go Ninja Waunakee. Games and a sample pizza night.', capacity: 16, registered: 5, memberPriceCents: 2500, nonMemberPriceCents: 3500, photo: '../../images/event-banners/parents-night.svg' },
      { id: 'gnv-pno', title: "Parents' Night Out", type: "Parents' Night Out", date: '2026-12-18', time: '18:00', locationId: 'goninjaV', blurb: 'Friday evening at Go Ninja Verona. Games and a sample pizza night.', capacity: 16, registered: 3, memberPriceCents: 2500, nonMemberPriceCents: 3500, photo: '../../images/event-banners/parents-night.svg' },
      { id: 'gnw-skills', title: 'Ninja skills night', type: 'Clinic', date: '2026-12-09', time: '17:30', locationId: 'goninjaW', blurb: 'A Go Ninja skills night. Stays on the Go Ninja portal unless someone checks the box.', capacity: 18, registered: 2, memberPriceCents: 0, nonMemberPriceCents: 1500, showInLvlupMemberPortal: false, photo: '../../images/event-banners/clinic.svg' },
      { id: 'belt-test', title: 'Belt test', type: 'Belt test', date: '2026-12-12', time: '09:00', locationId: 'waunakee', blurb: 'Color belts at Waunakee. Belt testing is included with tuition.', capacity: 40, registered: 12, memberPriceCents: 0, nonMemberPriceCents: 0, showInLvlupMemberPortal: false, photo: '../../images/event-banners/belt-test.svg' },
      { id: 'clinic', title: 'Sparring clinic', type: 'Clinic', date: '2026-12-05', time: '11:00', locationId: 'verona', blurb: 'Bring sparring gear if you have it.', capacity: 20, registered: 8, memberPriceCents: 4000, nonMemberPriceCents: 5500, showInLvlupMemberPortal: false, photo: '../../images/event-banners/clinic.svg' },
      { id: 'tournament', title: 'Winter tournament', type: 'Tournament', date: '2027-01-16', time: '08:00', locationId: 'eastmad', blurb: 'East Madison. Sample tournament day.', capacity: 80, registered: 22, memberPriceCents: 7500, nonMemberPriceCents: 9000, showInLvlupMemberPortal: false, photo: '../../images/event-banners/tournament.svg' },
      { id: 'parents-night', title: "Parents' Night Out", type: "Parents' Night Out", date: '2026-12-04', time: '18:00', locationId: 'eastmad', blurb: 'Drop off at East Madison. This LVLUP night is not a Go Ninja cross-brand listing.', capacity: 18, registered: 7, memberPriceCents: 2500, nonMemberPriceCents: 3500, showInLvlupMemberPortal: false, photo: '../../images/event-banners/parents-night.svg' },
      { id: 'open-mat', title: 'Open mat', type: 'Clinic', date: '2026-12-20', time: '12:00', locationId: 'waunakee', blurb: 'A full sample clinic at Waunakee. New signups join the waitlist.', capacity: 8, registered: 8, memberPriceCents: 0, nonMemberPriceCents: 0, showInLvlupMemberPortal: false, audience: 'members', eligiblePrograms: ['taekwondo'], waiverRequired: false, waitlist: 2, photo: '../../images/event-banners/clinic.svg' },
    ].map(decorateEvent));
  }

  function filterStudioEvents(events, filter, locationId) {
    if (filter === 'portal' || filter === 'cross-brand') {
      return events.filter(isCrossBrandLvlupOffer);
    }
    if (filter === 'school') {
      return events.filter(function (row) { return row.locationId === locationId; });
    }
    return events.slice();
  }

  function sortStaffEvents(events) {
    return events.slice().sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date))
        || String(a.time || '').localeCompare(String(b.time || ''))
        || String(a.title || '').localeCompare(String(b.title || ''));
    });
  }

  var EVENT_PROGRAMS = ['taekwondo', 'tigers', 'leadership', 'legacy', 'go-ninja', 'trials'];
  var EVENT_PROGRAM_LABELS = {
    taekwondo: 'Taekwondo',
    tigers: 'Tigers',
    leadership: 'ADP',
    legacy: 'Legacy',
    'go-ninja': 'Go Ninja',
    trials: 'Trials',
  };

  function eventProgramLabel(id) {
    return EVENT_PROGRAM_LABELS[id] || (String(id || '').charAt(0).toUpperCase() + String(id || '').slice(1));
  }

  function slugifyEvent(title, date) {
    var words = String(title || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
    var base = words || 'event';
    var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : '';
    return (day ? base + '-' + day : base).replace(/-+/g, '-').replace(/-+$/g, '').slice(0, 80);
  }

  // goninja.net has no event pages, so both brands use the lvlupma.com page.
  function publicEventUrl(brand, slug) {
    return 'https://lvlupma.com/events/' + slug;
  }

  function assignPublicLinks(events) {
    var taken = {};
    return (events || []).map(function (event) {
      var proposed = event.slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(event.slug) ? event.slug : slugifyEvent(event.title, event.date);
      var slug = proposed;
      var n = 2;
      while (taken[slug] && taken[slug] !== event.id) {
        slug = String(proposed + '-' + n).slice(0, 80).replace(/-+$/g, '');
        n += 1;
      }
      taken[slug] = event.id;
      return Object.assign({}, event, { slug: slug, publicUrl: publicEventUrl(event.brand, slug) });
    });
  }

  function priceLabel(cents) {
    var n = Math.max(0, Math.round(Number(cents) || 0));
    if (!n) return 'Included';
    var dollars = Math.floor(n / 100).toLocaleString('en-US');
    var coins = String(n % 100).padStart(2, '0');
    return '$' + dollars + '.' + coins;
  }

  function quoteEventPrice(event, buyer, code) {
    var list = buyer === 'member' ? (Number(event.memberPriceCents) || 0) : (Number(event.nonMemberPriceCents) || 0);
    var raw = String(code || '').trim().toUpperCase();
    if (!raw) return { listPriceCents: list, dueCents: list, discountCents: 0, error: '' };
    if (raw !== 'CAMP10') return { listPriceCents: list, dueCents: list, discountCents: 0, error: 'Unknown code ' + raw };
    if (event.eventType !== 'summer_camp') return { listPriceCents: list, dueCents: list, discountCents: 0, error: 'CAMP10 does not apply to this booking' };
    var discount = Math.round(list * 10 / 100);
    return { listPriceCents: list, dueCents: list - discount, discountCents: discount, error: '' };
  }

  function memberPortalEvents(today, brand, extras) {
    var rows = studioEvents(today);
    var ids = {};
    rows.forEach(function (row) { ids[row.id] = true; });
    (extras || []).forEach(function (row) {
      if (!row || ids[row.id]) return;
      rows.push(decorateEvent(row));
      ids[row.id] = true;
    });
    return assignPublicLinks(rows.filter(function (row) {
      if (brand === 'goninja') return row.brand === 'goninja' || row.brand === 'lvlup';
      return row.brand === 'lvlup' || row.showInLvlupMemberPortal === true;
    })).sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date)) || String(a.title || '').localeCompare(String(b.title || ''));
    });
  }

  function upcomingEvents(today) {
    return memberPortalEvents(today, 'lvlup', []);
  }

  var EVENT_BANNER_FILES = {
    summer_camp: 'summer-camp.svg',
    pno: 'parents-night.svg',
    belt_test: 'belt-test.svg',
    clinic: 'clinic.svg',
    tournament: 'tournament.svg',
    party: 'party.svg',
    seminar: 'seminar.svg',
    other: 'other.svg',
  };

  function eventBannerPath(eventType) {
    var file = EVENT_BANNER_FILES[eventType] || EVENT_BANNER_FILES.other;
    return '../../images/event-banners/' + file;
  }

  function safeEventPhoto(url) {
    var value = String(url || '').trim();
    if (/^https:\/\/[^\s"'<>]+$/.test(value)) return value;
    if (/^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml)[^\s"'<>]*$/.test(value)) return value;
    if (/^(?:\.\.\/){2}images\/event-banners\/[a-z0-9-]+\.svg$/.test(value)) return value;
    return '';
  }

  function eventBannerSrc(row) {
    var photo = safeEventPhoto(row && (row.photo || row.banner));
    if (photo) return photo;
    // Other has no type artwork. The slate art-other block is the neutral default.
    if (normalizeEventType(row && row.eventType) === 'other') return '';
    return safeEventPhoto(eventBannerPath(row && row.eventType));
  }

  function eventLogoSrc(row) {
    return row && row.brand === 'goninja'
      ? '../../images/goninja-logo-white.png'
      : '../../images/lvlup-logo-white.png';
  }

  function eventBannerMedia(row, escape, schoolName) {
    var src = eventBannerSrc(row);
    var place = typeof schoolName === 'function' ? schoolName(row.locationId) : '';
    var badge = place ? '<span class="event-banner-loc">' + escape(place) + '</span>' : '';
    var picture = src
      ? '<img class="event-banner-img" alt="" src="' + escape(src) + '">'
      : '<span class="event-banner-art ' + eventArtClass(row && row.eventType) + '"></span>';
    return '<span class="event-banner-media">' + picture +
      '<img class="event-banner-logo" alt="" src="' + escape(eventLogoSrc(row)) + '">' +
      badge + '</span>';
  }

  /**
   * How many are in an event, in the same words on every staff page. An event with no limit has no
   * second number: "4 booked", never "4 / 0 booked".
   */
  function eventBookedText(row) {
    var reg = Math.max(0, Number(row && row.registered) || 0);
    var cap = Math.max(0, Number(row && row.capacity) || 0);
    return cap ? reg + ' / ' + cap + ' booked' : reg + ' booked';
  }

  /** The room that is left, in the same words on every staff page. `left` may be left out. */
  function eventRoomText(capacity, left) {
    var cap = Math.max(0, Number(capacity) || 0);
    if (!cap) return 'No limit';
    var room = Math.max(0, Number(left) || 0);
    return room === 0 ? 'Full' : room === 1 ? '1 spot left' : room + ' spots left';
  }

  /**
   * `allow` is a school id, or a function that gets the school id and the event.
   * `opts.publishedOnly` leaves out drafts. `opts.limit` keeps the soonest few.
   */
  function deskUpcomingEvents(events, today, allow, opts) {
    var day = String(today || '');
    var rows = (events || []).filter(function (row) {
      if (!row || !row.date) return false;
      if (opts && opts.publishedOnly && row.published === false) return false;
      var end = row.endDate || row.date;
      if (end < day) return false;
      if (typeof allow === 'function') return allow(row.locationId, row) !== false;
      if (allow && allow !== 'all') return row.locationId === allow;
      return true;
    }).sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date)) || String(a.title || '').localeCompare(String(b.title || ''));
    });
    return opts && opts.limit > 0 ? rows.slice(0, opts.limit) : rows;
  }

  /**
   * `opts`: publishedOnly and limit as above. `fold: true` makes the heading a button that folds the
   * section shut, and `folded` says it is shut now. `loading` is the words to show while the list is on its way.
   */
  function eventStripHtml(events, today, allow, esc, schoolName, opts) {
    var escape = typeof esc === 'function' ? esc : function (value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
      });
    };
    var label = typeof schoolName === 'function' ? schoolName : function (id) { return id || ''; };
    var every = deskUpcomingEvents(events, today, allow, opts ? { publishedOnly: opts.publishedOnly } : null);
    var rows = opts && opts.limit > 0 ? every.slice(0, opts.limit) : every;
    var cards = rows.map(function (row) {
      var when = prettyDate(row.date);
      if (row.endDate && row.endDate !== row.date) when += ' – ' + prettyDate(row.endDate);
      return '<button type="button" class="event-banner" data-act="event-jump" data-id="' + escape(row.id) + '">' +
        eventBannerMedia(row, escape, label) +
        '<span class="event-banner-copy"><strong>' + escape(row.title) + '</strong>' +
        '<span class="event-banner-date">' + escape(when) + '</span>' +
        '<span class="meta">' + escape(label(row.locationId)) + '</span>' +
        '<span class="event-banner-booked">' + escape(eventBookedText(row)) + '</span></span></button>';
    }).join('');
    var more = every.length - rows.length;
    var body = opts && opts.loading
      ? '<p class="quiet" role="status">' + escape(opts.loading) + '</p>'
      : cards
        ? '<div class="event-scroll" tabindex="0" aria-label="Upcoming events">' + cards + '</div>' +
          (more > 0 ? '<p class="quiet">' + (more === 1 ? '1 more event is' : more + ' more events are') + ' in All events.</p>' : '')
        : '<p class="quiet">No upcoming events for this school.</p>';
    var all = '<button type="button" class="textbtn" data-act="tab" data-tab="events">All events</button>';
    if (opts && opts.fold) {
      var shut = opts.folded === true;
      var count = opts.loading ? '' : every.length === 1 ? '1 event' : every.length + ' events';
      return '<section class="event-strip event-fold" aria-label="Upcoming events"><div class="event-strip-head">' +
        '<h2><button type="button" class="home-fold" data-act="home-events-fold" aria-expanded="' + (shut ? 'false' : 'true') + '"><strong>Upcoming events</strong>' +
        (count ? '<span class="meta">' + escape(count) + '</span>' : '') + '</button></h2>' + all + '</div>' + (shut ? '' : body) + '</section>';
    }
    return '<section class="event-strip" aria-label="Upcoming events"><div class="event-strip-head"><h2>Upcoming events</h2>' +
      all + '</div>' + body + '</section>';
  }

  function memberEventBannersHtml(events, today, esc, schoolName) {
    var escape = typeof esc === 'function' ? esc : function (value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
      });
    };
    var label = typeof schoolName === 'function' ? schoolName : function (id) { return id || ''; };
    var rows = deskUpcomingEvents(events, today, 'all');
    if (!rows.length) return '';
    var cards = rows.map(function (row) {
      var when = prettyDate(row.date);
      if (row.endDate && row.endDate !== row.date) when += ' – ' + prettyDate(row.endDate);
      return '<button type="button" class="event-banner" data-act="event-open" data-id="' + escape(row.id) + '">' +
        eventBannerMedia(row, escape, label) +
        '<span class="event-banner-copy"><span class="event-banner-type">' + escape(row.type || 'Event') + '</span>' +
        '<strong>' + escape(row.title) + '</strong>' +
        '<span class="event-banner-date">' + escape(when) + '</span>' +
        '<span class="meta">' + escape(label(row.locationId)) + '</span></span></button>';
    }).join('');
    return '<section class="event-strip member-events" aria-label="Featured events"><div class="event-strip-head"><h2>Featured events</h2>' +
      '<button type="button" class="textbtn" data-act="events-all">All events</button></div>' +
      '<div class="event-scroll" tabindex="0" aria-label="Featured events">' + cards + '</div></section>';
  }

  function partyDates(today) {
    var saturday = nextWeekday(today, 6);
    return [saturday, addDays(saturday, 7), addDays(saturday, 14)];
  }

  var SHIFT_STAFF = [
    { staffId: 'st-alex', school: 'waunakee', role: 'Lead', pattern: 'lead', skip: [] },
    { staffId: 'st-ellis', school: 'eastmad', role: 'Instructor', pattern: 'late', skip: [1] },
    { staffId: 'st-rowan', school: 'verona', role: 'Front Desk', pattern: 'full', skip: [4] },
    { staffId: 'st-harper', school: 'goninjaW', role: 'Ops', pattern: 'mid', skip: [3] },
    { staffId: 'st-micah', school: 'deforest', role: 'Front Desk', pattern: 'full', skip: [2] },
  ];

  function sampleStaffShifts(today) {
    var rows = [];
    var i;
    for (i = 0; i < 7; i++) {
      var date = addDays(today, i);
      SHIFT_STAFF.forEach(function (person) {
        var open = schoolOpen(person.school, date);
        if (!open) return;
        var day = weekdayOf(date);
        if (person.skip && person.skip.indexOf(day) >= 0) return;
        var start = open.start;
        var end = open.end;
        if (person.pattern === 'late') start = Math.min(open.end - 120, open.start + 120);
        else if (person.pattern === 'mid') {
          start = Math.min(open.end - 120, open.start + 60);
          end = Math.min(open.end, start + 240);
        } else if (person.pattern === 'lead') end = Math.min(open.end, start + 270);
        if (end <= start) return;
        rows.push({
          id: person.staffId + '-' + date,
          staffId: person.staffId,
          date: date,
          locationId: person.school,
          start: hhmm(start),
          end: hhmm(end),
          role: person.role,
        });
      });
    }
    return rows;
  }

  function classHeadcount(cls, bookings) {
    var extra = 0;
    var wait = 0;
    (bookings || []).forEach(function (row) {
      if (!row || row.classId !== cls.id || row.status === 'cancelled') return;
      if (row.status === 'waitlist') wait += 1;
      else if (row.status === 'booked') extra += 1;
    });
    return {
      enrolled: (Number(cls.booked) || 0) + extra,
      capacity: Number(cls.capacity) || 0,
      waitlist: wait,
    };
  }

  var NAME_A = ['ba', 'be', 'ca', 'de', 'el', 'fi', 'ka', 'le', 'ma', 'no', 'pa', 'ri', 'sa', 'te'];
  var NAME_B = ['len', 'vin', 'wick', 'ner', 'low', 'cott', 'rel', 'tan', 'lin', 'mos', 'sol', 'pen'];

  function samplePersonName(index) {
    var n = Math.abs(Number(index) || 0);
    function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }
    var first = cap(NAME_A[n % NAME_A.length] + NAME_B[Math.floor(n / NAME_A.length) % NAME_B.length]);
    var last = cap(NAME_A[(n * 3 + 1) % NAME_A.length] + NAME_B[(n * 5 + 2) % NAME_B.length]);
    return first + ' ' + last;
  }

  function monthCells(iso) {
    var parts = String(iso).split('-').map(Number);
    var first = new Date(Date.UTC(parts[0], parts[1] - 1, 1));
    var days = new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
    var lead = first.getUTCDay();
    var cells = [];
    var i;
    for (i = 0; i < lead; i++) cells.push({ iso: '', inMonth: false, day: '' });
    for (i = 1; i <= days; i++) {
      var day = new Date(Date.UTC(parts[0], parts[1] - 1, i)).toISOString().slice(0, 10);
      cells.push({ iso: day, inMonth: true, day: i });
    }
    return cells;
  }

  root.CrmRules = {
    vimeoUrl: VIMEO,
    addDays: addDays,
    chicagoToday: chicagoToday,
    mondayOf: mondayOf,
    nextWeekday: nextWeekday,
    prettyDate: prettyDate,
    prettyTime: prettyTime,
    cycleTheme: cycleTheme,
    nextFulfillmentStatus: nextFulfillmentStatus,
    actionLabel: actionLabel,
    orderStatusLabel: orderStatusLabel,
    classFits: classFits,
    seatsLeft: seatsLeft,
    claimPartySlot: claimPartySlot,
    classesForWeek: classesForWeek,
    schoolOpen: schoolOpen,
    weekdayOf: weekdayOf,
    minutesOf: minutesOf,
    hhmm: hhmm,
    classSchools: CLASS_SCHOOLS,
    videosFor: videosFor,
    upcomingEvents: upcomingEvents,
    studioEvents: studioEvents,
    decorateEvent: decorateEvent,
    defaultShowInLvlupMemberPortal: defaultShowInLvlupMemberPortal,
    visibleToBrands: visibleToBrands,
    isCrossBrandLvlupOffer: isCrossBrandLvlupOffer,
    isGoNinjaLocation: isGoNinjaLocation,
    normalizeEventType: normalizeEventType,
    eventTypeLabel: eventTypeLabel,
    eventArtClass: eventArtClass,
    staffEventTypes: function () { return STAFF_EVENT_TYPES.slice(); },
    filterStudioEvents: filterStudioEvents,
    sortStaffEvents: sortStaffEvents,
    slugifyEvent: slugifyEvent,
    publicEventUrl: publicEventUrl,
    assignPublicLinks: assignPublicLinks,
    priceLabel: priceLabel,
    quoteEventPrice: quoteEventPrice,
    eventPrograms: EVENT_PROGRAMS,
    eventProgramLabel: eventProgramLabel,
    memberPortalEvents: memberPortalEvents,
    deskUpcomingEvents: deskUpcomingEvents,
    eventStripHtml: eventStripHtml,
    eventBookedText: eventBookedText,
    eventRoomText: eventRoomText,
    memberEventBannersHtml: memberEventBannersHtml,
    eventBannerMedia: eventBannerMedia,
    eventBannerSrc: eventBannerSrc,
    safeEventPhoto: safeEventPhoto,
    partyDates: partyDates,
    monthCells: monthCells,
    sampleStaffShifts: sampleStaffShifts,
    classHeadcount: classHeadcount,
    samplePersonName: samplePersonName,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
