/* Builds the staff-desk sample roster from crm/preview/gymdesk-counts-2026-11-30.js.
   Names come from a seeded syllable mixer. Counts come from the seed file.
   Unique campers are counted from booking member ids. */
(function (root) {
  var PAGE_SIZE = 40;
  var LINE_OPTIONS = [25, 40, 50, 100];
  var LVLUP = { waunakee: 1, verona: 1, eastmad: 1, deforest: 1 };
  var COLORS = {
    waunakee: '#1d4ed8',
    verona: '#0f766e',
    eastmad: '#b45309',
    deforest: '#64748b',
    goninjaW: '#1e3a8a',
    goninjaV: '#6d28d9',
  };
  var S1 = ['ba', 'be', 'bi', 'bo', 'bra', 'bre', 'ca', 'ce', 'ci', 'co', 'da', 'de', 'di', 'do', 'dra', 'el', 'fi', 'fo', 'ga', 'ge', 'gi', 'ka', 'ke', 'ki', 'ko', 'la', 'le', 'li', 'lo', 'ma', 'me', 'mi', 'mo', 'na', 'ne', 'ni', 'no', 'pa', 'pe', 'pi'];
  var S2 = ['len', 'vin', 'del', 'wick', 'ner', 'bel', 'don', 'ven', 'low', 'cott', 'rel', 'tan', 'vor', 'lin', 'mos', 'ren', 'vik', 'sol', 'bry', 'tha', 'mun', 'kie', 'dex', 'hol', 'pen', 'rim', 'saf', 'wen', 'yor', 'zel'];
  var BELTS = ['White', 'Yellow', 'Orange', 'Green', 'Camo', 'Red'];

  function fail(message) { throw new Error(message); }

  function sum(obj) {
    return Object.keys(obj || {}).reduce(function (total, key) { return total + Number(obj[key] || 0); }, 0);
  }

  function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function mulberry32(seed) {
    var state = seed >>> 0;
    return function () {
      state = (state + 0x6D2B79F5) >>> 0;
      var t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function nameFromIndex(index) {
    var n1 = S1.length;
    var n2 = S2.length;
    var a = index % n1;
    var b = Math.floor(index / n1) % n2;
    var c = (index * 3 + 7) % n1;
    var d = (index * 5 + 1) % n2;
    return { first: cap(S1[a] + S2[b]), last: cap(S1[c] + S2[d]) };
  }

  function labelFor(programs) {
    var tkd = programs.indexOf('tkd') >= 0;
    var fit = programs.indexOf('fitboxing') >= 0;
    var mov = programs.indexOf('movement') >= 0;
    var aft = programs.indexOf('afterschool') >= 0;
    if (tkd && fit) return 'Taekwondo and Fitboxing';
    if (tkd) return 'Taekwondo';
    if (fit) return 'Fitboxing';
    if (mov && aft) return 'Movement Academy and After School';
    if (mov) return 'Movement Academy';
    if (aft) return 'After School Program 2026-27';
    return 'No program';
  }

  function classProgram(school, programs) {
    if (String(school).indexOf('goninja') === 0 || programs.indexOf('movement') >= 0 || programs.indexOf('afterschool') >= 0) return 'Go Ninja';
    return 'Taekwondo';
  }

  function isLvlup(school) { return !!LVLUP[school]; }

  function schoolName(config, id) {
    var row = config.schools[id];
    return row ? row.name : id;
  }

  function validateConfig(config) {
    if (!config || config.label !== 'as of Nov 30, 2026 (GymDesk, approximate program split)') {
      fail('Seed config is missing its GymDesk count label.');
    }
    var lvlup = 0;
    ['waunakee', 'verona', 'eastmad', 'deforest'].forEach(function (id) {
      var active = sum(config.schools[id].active);
      lvlup += active;
    });
    if (lvlup !== config.lvlupActive) fail('LVLUP active total does not match the school buckets.');
    var gnw = config.schools.goninjaW;
    if (sum(gnw.active) !== 152) fail('Go Ninja Waunakee active buckets must total 152.');
    if (gnw.active.movementOnly + gnw.active.movementAndAfterschool + gnw.active.movementAndWaitlist !== gnw.movementAcademy) {
      fail('Movement Academy total does not match the Go Ninja Waunakee buckets.');
    }
    if (gnw.active.movementAndAfterschool + gnw.active.afterschoolOnly !== gnw.afterschool2026) {
      fail('After School 2026-27 total does not match the Go Ninja Waunakee buckets.');
    }
    var weeks = 0;
    var unique = 0;
    var weekIds = {};
    config.camps.weeks.forEach(function (week) { weekIds[week.id] = week; });
    config.camps.programs.forEach(function (program) {
      var booked = sum(program.weeks);
      weeks += booked;
      unique += program.uniqueCampers;
      Object.keys(program.weeks).forEach(function (id) {
        if (!weekIds[id]) fail('Camp week ' + id + ' is not on the calendar.');
      });
      var maxWeek = 0;
      Object.keys(program.weeks).forEach(function (id) { if (program.weeks[id] > maxWeek) maxWeek = program.weeks[id]; });
      if (program.uniqueCampers < maxWeek || program.uniqueCampers > booked) {
        fail(program.id + ' unique campers do not fit the weekly bookings.');
      }
    });
    var pairs = config.camps.pairs.reduce(function (total, pair) { return total + pair.count; }, 0);
    if (pairs !== config.camps.crossSchoolCampers) fail('Cross-school camp pairs must add up to 16.');
    if (weeks !== config.camps.totalCamperWeeks) fail('Camp weeks do not add up to the season total.');
    if (unique - pairs !== config.camps.totalUniqueCampers) fail('Unique camper total does not match the school counts minus kids at two places.');
    var upcoming = config.nma.upcoming.reduce(function (total, row) { return total + row.enrolled; }, 0);
    var past = config.nma.past.reduce(function (total, row) { return total + row.enrolled; }, 0);
    if (config.nma.current.length !== 0) fail('Current NMA sessions are none on this snapshot.');
    if (upcoming !== 13 || past !== 114) fail('NMA enrolled totals do not match the snapshot.');
  }

  function pushMember(bucket, spec) {
    var programs = spec.programs.slice();
    var school = spec.school;
    var goninja = String(school).indexOf('goninja') === 0;
    bucket.seq[school] = (bucket.seq[school] || 0) + 1;
    var id = spec.id || ('sample-' + school + '-' + String(bucket.seq[school]).padStart(4, '0'));
    var member = {
      id: id,
      first: '',
      last: '',
      role: 'student',
      status: spec.status,
      school: school,
      programs: programs,
      program: classProgram(school, programs),
      programLabel: labelFor(programs),
      belt: BELTS[bucket.members.length % BELTS.length],
      beltRank: 'color',
      stripes: 0,
      stripesNeed: 3,
      classes: 0,
      classesNeed: 12,
      plan: goninja ? 'Movement' : 'Core',
      planId: goninja ? 'movement' : 'core',
      planCents: goninja ? 8900 : 20900,
      tag: spec.status === 'frozen' ? 'Frozen' : spec.status === 'past' ? 'Past' : 'Active',
      soldBy: 'Alex Sample',
      card: 'ok',
      registrationBlocks: spec.status === 'active' && bucket.seq[school] % 23 === 1
        ? ['past_due']
        : spec.status === 'active' && bucket.seq[school] % 23 === 2
          ? ['no_payment_method']
          : [],
      note: 'Sample name for the Nov 30, 2026 count preview.',
      fictional: true,
      nmaSession: spec.nmaSession || '',
    };
    bucket.members.push(member);
    bucket.byId[id] = member;
    return member;
  }

  function addCopies(bucket, count, spec) {
    var i;
    for (i = 0; i < count; i++) pushMember(bucket, spec);
  }

  function addLvlup(bucket, school, active, frozen) {
    addCopies(bucket, active.tkdOnly, { school: school, status: 'active', programs: ['tkd'] });
    addCopies(bucket, active.fitboxingOnly, { school: school, status: 'active', programs: ['fitboxing'] });
    addCopies(bucket, active.both, { school: school, status: 'active', programs: ['tkd', 'fitboxing'] });
    addCopies(bucket, active.neither, { school: school, status: 'active', programs: [] });
    addCopies(bucket, frozen, { school: school, status: 'frozen', programs: [] });
  }

  function addNinja(bucket, school, active) {
    addCopies(bucket, active.movementOnly || 0, { school: school, status: 'active', programs: ['movement'] });
    addCopies(bucket, active.movementAndAfterschool || 0, { school: school, status: 'active', programs: ['movement', 'afterschool'] });
    addCopies(bucket, active.movementAndWaitlist || 0, { school: school, status: 'active', programs: ['movement', 'afterschool-waitlist'] });
    addCopies(bucket, active.afterschoolOnly || 0, { school: school, status: 'active', programs: ['afterschool'] });
    addCopies(bucket, active.noProgram || 0, { school: school, status: 'active', programs: [] });
  }

  function activeIds(bucket, school, pred) {
    return bucket.members.filter(function (member) {
      return member.school === school && member.status === 'active' && (!pred || pred(member));
    }).map(function (member) { return member.id; });
  }

  function fillWeeks(weeks, ids) {
    var seats = weeks.map(function (week) {
      return { id: week.id, start: week.start, end: week.end, count: week.count, ids: [] };
    });
    var cursor = 0;
    ids.forEach(function (id) {
      var guard = 0;
      while (seats[cursor].ids.length >= seats[cursor].count) {
        cursor = (cursor + 1) % seats.length;
        guard += 1;
        if (guard > seats.length) fail('No open camp seat for a primary week.');
      }
      seats[cursor].ids.push(id);
      cursor = (cursor + 1) % seats.length;
    });
    seats.forEach(function (week) {
      var start = 0;
      var spins = 0;
      while (week.ids.length < week.count) {
        var id = ids[start % ids.length];
        start += 1;
        spins += 1;
        if (week.ids.indexOf(id) < 0) week.ids.push(id);
        if (spins > ids.length * 4) fail('Could not fill camp week ' + week.id);
      }
    });
    return seats;
  }

  function peopleIn(bookings, programId) {
    var seen = {};
    var out = [];
    bookings.forEach(function (row) {
      if (row.programId === programId && !seen[row.memberId]) {
        seen[row.memberId] = true;
        out.push(row.memberId);
      }
    });
    return out;
  }

  function weeksOf(bookings, memberId) {
    var out = {};
    bookings.forEach(function (row) { if (row.memberId === memberId) out[row.weekId] = true; });
    return out;
  }

  function clashes(left, right) {
    var key;
    for (key in left) if (right[key]) return true;
    return false;
  }

  function shareCampers(bookings, pairs) {
    var shared = {};
    pairs.forEach(function (pair) {
      var made = 0;
      var donors = peopleIn(bookings, pair.from);
      var guard = 0;
      while (made < pair.count && guard < donors.length) {
        var donor = donors[guard];
        guard += 1;
        if (shared[donor]) continue;
        var donorWeeks = weeksOf(bookings, donor);
        var recipients = peopleIn(bookings, pair.to);
        var recipient = null;
        recipients.forEach(function (cand) {
          if (recipient || shared[cand] || cand === donor) return;
          if (clashes(donorWeeks, weeksOf(bookings, cand))) return;
          recipient = cand;
        });
        if (!recipient) continue;
        bookings.forEach(function (row) {
          if (row.programId === pair.to && row.memberId === recipient) row.memberId = donor;
        });
        shared[donor] = true;
        shared[recipient] = true;
        made += 1;
      }
      if (made !== pair.count) fail('Could not share ' + pair.count + ' campers from ' + pair.from + ' to ' + pair.to);
    });
  }

  function buildBookings(config, bucket) {
    var calendar = {};
    config.camps.weeks.forEach(function (week) { calendar[week.id] = week; });
    var bookings = [];
    config.camps.programs.forEach(function (program) {
      var ids = activeIds(bucket, program.school).slice(0, program.uniqueCampers);
      if (ids.length !== program.uniqueCampers) fail(program.id + ' does not have enough sample members.');
      var weeks = Object.keys(program.weeks).map(function (id) {
        return { id: id, start: calendar[id].start, end: calendar[id].end, count: program.weeks[id] };
      });
      fillWeeks(weeks, ids).forEach(function (week) {
        week.ids.forEach(function (memberId, index) {
          bookings.push({
            id: program.id + '-' + week.id + '-' + String(index + 1).padStart(3, '0'),
            programId: program.id,
            school: program.school,
            name: program.name,
            weekId: week.id,
            start: week.start,
            end: week.end,
            memberId: memberId,
          });
        });
      });
    });
    shareCampers(bookings, config.camps.pairs);
    return bookings;
  }

  function assignAcademy(config, bucket) {
    var pool = {};
    function take(school, count, sessionId) {
      pool[school] = pool[school] || activeIds(bucket, school, function (member) {
        return member.programs.indexOf('movement') >= 0 && !member.nmaSession;
      });
      var chosen = pool[school].splice(0, count);
      if (chosen.length !== count) fail('Not enough Movement Academy members for ' + sessionId);
      chosen.forEach(function (id) { bucket.byId[id].nmaSession = sessionId; });
    }
    config.nma.upcoming.forEach(function (session) { take(session.school, session.enrolled, session.id); });
    var pastN = 0;
    config.nma.past.forEach(function (session) {
      var i;
      for (i = 0; i < session.enrolled; i++) {
        pastN += 1;
        pushMember(bucket, {
          id: 'sample-past-' + String(pastN).padStart(4, '0'),
          school: session.school,
          status: 'past',
          programs: ['movement'],
          nmaSession: session.id,
        });
      }
    });
  }

  var GUARDIAN_FIRST = ['Morgan', 'Quinn', 'Rowan', 'Skyler', 'Harper', 'Reese', 'Cameron', 'Drew'];
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Group the generated roster into fictional families. Names stay as assigned.
  // Every 8th person in a school is left unlinked so a profile can start a family.
  function assignFamilies(bucket) {
    var bySchool = {};
    var schoolOrder = [];
    bucket.members.forEach(function (member) {
      member.familyId = '';
      if (!bySchool[member.school]) {
        bySchool[member.school] = [];
        schoolOrder.push(member.school);
      }
      bySchool[member.school].push(member);
    });
    var families = [];
    schoolOrder.forEach(function (school) {
      var list = bySchool[school];
      var cursor = 0;
      var seq = 0;
      var previous = null;
      while (cursor < list.length) {
        seq += 1;
        if (seq % 8 === 0) {
          cursor += 1;
          continue;
        }
        var size = seq % 2 === 0 ? 3 : 2;
        var group = list.slice(cursor, cursor + size);
        if (group.length < 2 && previous) {
          group.forEach(function (member) { member.familyId = previous.id; });
          cursor += group.length;
          continue;
        }
        var primary = group[0];
        var fam = {
          id: 'fam-' + school + '-' + String(seq).padStart(3, '0'),
          name: primary.first + ' ' + primary.last + ' family',
          school: school,
          guardian: seq % 2 === 1 ? { first: GUARDIAN_FIRST[seq % GUARDIAN_FIRST.length], last: primary.last } : null,
        };
        group.forEach(function (member) { member.familyId = fam.id; });
        families.push(fam);
        previous = fam;
        cursor += group.length;
      }
    });
    bucket.families = families;
  }

  function assignNames(members) {
    if (S1.length * S2.length < members.length) fail('Name mixer is smaller than the roster.');
    var rng = mulberry32(0x5eed2026);
    var order = members.map(function (_, index) { return index; });
    var i;
    for (i = order.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var swap = order[i];
      order[i] = order[j];
      order[j] = swap;
    }
    var seen = {};
    members.forEach(function (member, index) {
      var name = nameFromIndex(order[index]);
      var key = name.first + '|' + name.last;
      if (seen[key]) fail('Generated a duplicate sample name.');
      seen[key] = true;
      member.first = name.first;
      member.last = name.last;
    });
  }

  function uniqueFromBookings(bookings) {
    var seen = {};
    var count = 0;
    var i;
    if (!bookings || !bookings.length) return { status: 'pending', count: null, approx: false };
    for (i = 0; i < bookings.length; i++) {
      var id = bookings[i].memberId;
      if (!id) return { status: 'pending', count: null, approx: false };
      if (!seen[id]) {
        seen[id] = true;
        count += 1;
      }
    }
    return { status: 'known', count: count, approx: false };
  }

  function sameWeekTwice(bookings) {
    var seen = {};
    var i;
    for (i = 0; i < bookings.length; i++) {
      var key = bookings[i].memberId + '|' + bookings[i].weekId;
      if (seen[key]) return true;
      seen[key] = true;
    }
    return false;
  }

  function generate(config) {
    validateConfig(config);
    var bucket = { members: [], byId: {}, seq: {} };
    Object.keys(config.schools).forEach(function (id) {
      var school = config.schools[id];
      if (school.brand === 'LVLUP') addLvlup(bucket, id, school.active, school.frozen || 0);
      else addNinja(bucket, id, school.active);
    });
    var bookings = buildBookings(config, bucket);
    assignAcademy(config, bucket);
    assignNames(bucket.members);
    assignFamilies(bucket);
    if (sameWeekTwice(bookings)) fail('A sample camper is booked twice in the same week.');
    return { config: config, members: bucket.members, byId: bucket.byId, bookings: bookings, families: bucket.families };
  }

  var cache = null;
  function built() {
    if (!cache) cache = generate(root.CRM_GYMDESK_COUNTS);
    return cache;
  }

  function schoolOk(member, school) {
    if (!school || school === 'all') return true;
    if (school === 'lvlup') return isLvlup(member.school);
    return member.school === school;
  }

  function has(member, program) { return member.programs.indexOf(program) >= 0; }

  function programOk(member, program) {
    if (program === 'frozen') return member.status === 'frozen';
    if (member.status !== 'active') return false;
    if (!program || program === 'all') return true;
    if (program === 'tkd') return has(member, 'tkd');
    if (program === 'fitboxing') return has(member, 'fitboxing');
    if (program === 'both') return has(member, 'tkd') && has(member, 'fitboxing');
    if (program === 'movement') return has(member, 'movement');
    if (program === 'afterschool') return has(member, 'afterschool');
    if (program === 'both-ninja') return has(member, 'movement') && has(member, 'afterschool');
    return false;
  }

  // Portal collar order, highest first. Same four collars as legacy.html.
  var LEGACY_COLLARS_HIGH = [
    { key: 'black', name: 'Black Collar' },
    { key: 'brb', name: 'Black/Red/Black Collar' },
    { key: 'rb', name: 'Red/Black Collar' },
    { key: 'red', name: 'Red Collar' },
  ];
  var LEGACY_JOBS = {
    1: 'Connector', 2: 'Greeter', 3: 'Line Leader', 4: 'Partner Coach', 5: 'Warm-Up Leader',
    6: 'Drill Leader', 7: 'New Student Buddy', 8: 'Station Coach', 9: 'Class Teacher',
  };

  function collarForPractice(level, finishedNinth) {
    if (finishedNinth) return 'black';
    if (level >= 7) return 'brb';
    if (level >= 4) return 'rb';
    if (level >= 1) return 'red';
    return '';
  }

  function legacyPractice() {
    function pick(school, status) {
      return built().members.filter(function (member) {
        return member.school === school && member.status === status;
      }).slice().sort(function (a, b) { return a.id.localeCompare(b.id); });
    }
    var rows = [];
    var waunakee = pick('waunakee', 'active');
    var n;
    for (n = 1; n <= 9; n++) {
      var member = waunakee[n - 1];
      rows.push({
        memberId: member.id,
        level: n,
        collarKey: collarForPractice(n, n === 9),
        school: member.school,
        status: member.status,
        first: member.first,
        last: member.last,
      });
    }
    var open = waunakee[9];
    rows.push({
      memberId: open.id, level: null, collarKey: '', school: open.school, status: open.status,
      first: open.first, last: open.last,
    });
    var verona = pick('verona', 'active')[0];
    rows.push({
      memberId: verona.id, level: 4, collarKey: 'rb', school: verona.school, status: verona.status,
      first: verona.first, last: verona.last,
    });
    var frozen = pick('waunakee', 'frozen')[0];
    rows.push({
      memberId: frozen.id, level: 2, collarKey: 'red', school: frozen.school, status: frozen.status,
      first: frozen.first, last: frozen.last,
    });
    return rows;
  }

  function legacyById() {
    var map = {};
    legacyPractice().forEach(function (row) { map[row.memberId] = row; });
    return map;
  }

  function programCounts(members) {
    var active = members.filter(function (member) { return member.status === 'active'; });
    return {
      all: active.length,
      tkd: active.filter(function (member) { return has(member, 'tkd'); }).length,
      fitboxing: active.filter(function (member) { return has(member, 'fitboxing'); }).length,
      both: active.filter(function (member) { return has(member, 'tkd') && has(member, 'fitboxing'); }).length,
      movement: active.filter(function (member) { return has(member, 'movement'); }).length,
      afterschool: active.filter(function (member) { return has(member, 'afterschool'); }).length,
      bothNinja: active.filter(function (member) { return has(member, 'movement') && has(member, 'afterschool'); }).length,
      waitlist: active.filter(function (member) { return has(member, 'afterschool-waitlist'); }).length,
      none: active.filter(function (member) { return member.programs.length === 0; }).length,
      frozen: members.filter(function (member) { return member.status === 'frozen'; }).length,
    };
  }

  function brandsFor(school) {
    if (school === 'lvlup') return { lvlup: true, goninja: false };
    if (school === 'goninjaW' || school === 'goninjaV') return { lvlup: false, goninja: true };
    if (LVLUP[school]) return { lvlup: true, goninja: false };
    return { lvlup: true, goninja: true };
  }

  function filterMembers(opts) {
    opts = opts || {};
    var data = built();
    var query = String(opts.query || '').trim().toLowerCase();
    var scoped = data.members.filter(function (member) { return schoolOk(member, opts.school); });
    var counts = programCounts(scoped);
    var rows = opts.sessionId
      ? data.members.filter(function (member) { return member.nmaSession === opts.sessionId; })
      : scoped.filter(function (member) { return programOk(member, opts.program || 'all'); });
    if (opts.legacyOnly) {
      var legacyIds = legacyById();
      rows = rows.filter(function (member) { return !!legacyIds[member.id]; });
    }
    if (query) {
      rows = rows.filter(function (member) {
        return (member.first + ' ' + member.last + ' ' + member.programLabel).toLowerCase().indexOf(query) >= 0;
      });
    }
    rows.sort(function (a, b) {
      return a.last.localeCompare(b.last) || a.first.localeCompare(b.first) || a.id.localeCompare(b.id);
    });
    var pageSize = pageSizeOf(opts.pageSize == null ? PAGE_SIZE : opts.pageSize);
    var showAll = pageSize === 'all';
    var size = showAll ? Math.max(rows.length, 1) : pageSize;
    var pages = showAll ? 1 : Math.max(1, Math.ceil(rows.length / size));
    var page = showAll ? 1 : Math.min(pages, Math.max(1, opts.page || 1));
    var start = showAll ? 0 : (page - 1) * size;
    var visible = showAll ? rows.slice() : rows.slice(start, start + size);
    return {
      rows: visible,
      matchIds: rows.map(function (member) { return member.id; }),
      matches: rows.length,
      page: page,
      pages: pages,
      pageSize: showAll ? 'all' : size,
      from: rows.length ? start + 1 : 0,
      to: showAll ? rows.length : Math.min(rows.length, start + size),
      counts: counts,
    };
  }

  function pageSizeOf(value) {
    if (typeof value === 'string' && value.toLowerCase() === 'all') return 'all';
    var n = Number(value);
    if (!isFinite(n) || n < 1) return PAGE_SIZE;
    return Math.floor(n);
  }

  function selectedMap(ui) {
    if (!ui.rosterSelected || typeof ui.rosterSelected !== 'object' || Array.isArray(ui.rosterSelected)) ui.rosterSelected = {};
    return ui.rosterSelected;
  }

  function selectionSummary(ui, result) {
    var map = selectedMap(ui);
    var total = 0;
    Object.keys(map).forEach(function (id) { if (map[id]) total += 1; });
    var onPage = result.rows.filter(function (member) { return map[member.id]; }).length;
    var inList = 0;
    (result.matchIds || []).forEach(function (id) { if (map[id]) inList += 1; });
    var hidden = total - inList;
    var text = total + ' selected';
    if (total > 0 && onPage !== total) text += ' · ' + onPage + ' on this page';
    if (hidden > 0) text += ' · ' + hidden + ' not in this list';
    return { total: total, onPage: onPage, hidden: hidden, text: text };
  }

  function campBookings(school) {
    return built().bookings.filter(function (row) {
      if (!school || school === 'all') return true;
      if (school === 'lvlup') return isLvlup(row.school);
      return row.school === school;
    });
  }

  function campReport(school) {
    var config = built().config;
    var bookings = campBookings(school);
    var programs = config.camps.programs.filter(function (program) {
      if (!school || school === 'all') return true;
      if (school === 'lvlup') return isLvlup(program.school);
      return program.school === school;
    });
    var calendar = {};
    config.camps.weeks.forEach(function (week) { calendar[week.id] = week; });
    var groups = programs.map(function (program) {
      var rows = bookings.filter(function (row) { return row.programId === program.id; });
      var weekRows = Object.keys(program.weeks).map(function (id) {
        var count = rows.filter(function (row) { return row.weekId === id; }).length;
        return { id: id, label: calendar[id].label, count: count };
      });
      return {
        id: program.id,
        name: program.name,
        school: program.school,
        schoolName: schoolName(config, program.school),
        confirmed: program.confirmed === true,
        camperWeeks: rows.length,
        unique: uniqueFromBookings(rows),
        weeks: weekRows,
      };
    });
    var weekMap = {};
    bookings.forEach(function (row) {
      if (!weekMap[row.weekId]) weekMap[row.weekId] = [];
      weekMap[row.weekId].push(row);
    });
    var weeks = config.camps.weeks.filter(function (week) { return weekMap[week.id]; }).map(function (week) {
      var rows = weekMap[week.id];
      var segments = [];
      var seen = {};
      rows.forEach(function (row) {
        var key = row.programId;
        if (!seen[key]) {
          seen[key] = { programId: row.programId, school: row.school, name: row.name, count: 0, color: COLORS[row.school] || '#334155' };
          segments.push(seen[key]);
        }
        seen[key].count += 1;
      });
      return { id: week.id, label: week.label, start: week.start, end: week.end, total: rows.length, segments: segments };
    });
    var max = weeks.reduce(function (peak, week) { return Math.max(peak, week.total); }, 0);
    var unique = uniqueFromBookings(bookings);
    var groupUnique = groups.reduce(function (total, group) {
      return total + (group.unique.status === 'known' ? group.unique.count : 0);
    }, 0);
    var multi = !school || school === 'all' || school === 'lvlup';
    if (unique.status === 'known' && multi && config.camps.totalUniqueApprox) unique.approx = true;
    var overlap = unique.status === 'known' ? groupUnique - unique.count : 0;
    return {
      filter: school || 'all',
      weeks: weeks,
      max: max,
      groups: groups,
      camperWeeks: bookings.length,
      unique: unique,
      overlap: overlap,
    };
  }

  function sessionBucket(session, today) {
    if (session.datesUnknown || !session.start || !session.end) return 'past';
    if (session.start <= today && today <= session.end) return 'current';
    if (session.start > today) return 'upcoming';
    return 'past';
  }

  function nmaBoard(today, school) {
    var config = built().config;
    var sessions = config.nma.upcoming.concat(config.nma.past, config.nma.current).filter(function (session) {
      return schoolOk({ school: session.school }, school || 'all');
    }).map(function (session) {
      var memberIds = built().members.filter(function (member) { return member.nmaSession === session.id; }).map(function (member) { return member.id; });
      return {
        id: session.id,
        school: session.school,
        schoolName: schoolName(config, session.school),
        ages: session.ages,
        day: session.day || '',
        start: session.start || '',
        end: session.end || '',
        label: session.label || '',
        enrolled: session.enrolled,
        capacity: session.capacity || 0,
        datesUnknown: !!session.datesUnknown,
        bucket: sessionBucket(session, today),
        memberIds: memberIds,
      };
    });
    function group(name) { return sessions.filter(function (session) { return session.bucket === name; }); }
    return { today: today, current: group('current'), upcoming: group('upcoming'), past: group('past') };
  }

  function chip(act, id, label, count, on, pressedName) {
    return '<button type="button" class="chip count-chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-id="' + esc(id) + '" data-count="' + count + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      '<span>' + esc(label) + '</span><strong>' + count + '</strong></button>';
  }

  function banner() {
    return '<p class="sample-banner" role="note">' + esc(built().config.banner) + '</p>';
  }

  function paymentBadges(member) {
    var blocks = (member && member.registrationBlocks) || [];
    var html = '';
    if (blocks.indexOf('past_due') >= 0) html += '<span class="badge bad">Past due</span>';
    if (blocks.indexOf('no_payment_method') >= 0) html += '<span class="badge bad">No card</span>';
    return html;
  }

  function badges(member) {
    var html = isLvlup(member.school)
      ? '<span class="badge lvlup">LVLUP</span>'
      : '<span class="badge goninja">Go Ninja</span>';
    if (has(member, 'tkd') && has(member, 'fitboxing')) html += '<span class="badge both">TKD + Fitboxing</span>';
    if (has(member, 'movement') && has(member, 'afterschool')) html += '<span class="badge both">Movement + After School</span>';
    if (has(member, 'afterschool-waitlist')) html += '<span class="badge">waitlist</span>';
    if (member.status === 'frozen') html += '<span class="badge">Frozen</span>';
    if (member.status === 'past') html += '<span class="badge">Past</span>';
    html += paymentBadges(member);
    if (root.CrmWaivers) html += root.CrmWaivers.rosterBadge(member);
    return html;
  }

  function memberRow(member, on) {
    var place = schoolName(built().config, member.school);
    var name = member.first + ' ' + member.last;
    return '<div class="roster-pick-row' + (on ? ' is-selected' : '') + '">' +
      '<label class="roster-check"><input type="checkbox" class="roster-pick" data-id="' + esc(member.id) + '" aria-label="' + esc('Select ' + name) + '"' + (on ? ' checked' : '') + '></label>' +
      '<button type="button" class="rowbtn roster-row" data-act="open" data-id="' + esc(member.id) + '">' +
      '<span class="avatar"><span class="face">' + esc(member.first.slice(0, 1)) + '</span></span>' +
      '<span><strong>' + esc(name) + '</strong><span class="meta">' + esc(member.programLabel + ' · ' + place) + '</span></span>' +
      badges(member) + '</button></div>';
  }

  function linesControl(current) {
    var cur = current === 'all' ? 'all' : String(current);
    var options = LINE_OPTIONS.map(function (size) {
      return '<option value="' + size + '"' + (cur === String(size) ? ' selected' : '') + '>' + size + '</option>';
    }).join('') + '<option value="all"' + (cur === 'all' ? ' selected' : '') + '>All</option>';
    return '<label class="roster-lines">Lines per page <select class="roster-lines-select" aria-label="Lines per page">' + options + '</select></label>';
  }

  function rosterTools(ui, result) {
    var summary = selectionSummary(ui, result);
    var onPage = summary.onPage;
    var allOn = result.rows.length > 0 && onPage === result.rows.length;
    var mixed = onPage > 0 && !allOn;
    var selectLabel = result.pageSize === 'all' ? 'Select all ' + result.matches : 'Select page';
    var n = summary.total;
    var bulkBar = n > 0
      ? '<div class="roster-bulk" role="group" aria-label="Bulk actions for the ' + n + ' selected students">' +
          '<span class="roster-bulk-count">' + n + ' selected</span>' +
          '<button type="button" class="chip bulk-go" data-act="roster-bulk" data-action="email">✉ Email</button>' +
          '<button type="button" class="chip bulk-go" data-act="roster-bulk" data-action="sms">💬 Text</button>' +
          '<button type="button" class="chip" data-act="roster-bulk" data-action="group">🏷 Add to group</button>' +
          '<button type="button" class="chip" data-act="roster-bulk" data-action="hold">⏸ Hold</button>' +
          '<button type="button" class="textbtn" data-act="roster-clear">Clear</button>' +
        '</div>'
      : '';
    return '<div class="roster-tools" aria-label="Member selection and lines per page">' +
      '<label class="checkline roster-select-all"><input type="checkbox" class="roster-select-page" aria-label="' + esc(selectLabel) + '"' +
      (allOn ? ' checked' : '') + (mixed ? ' data-mixed="1"' : '') + (result.rows.length ? '' : ' disabled') + '> ' + esc(selectLabel) + '</label>' +
      '<span class="roster-selected-count">' + esc(summary.text) + '</span>' +
      '<button type="button" class="textbtn" data-act="roster-clear"' + (summary.total ? '' : ' disabled') + '>Clear</button>' +
      linesControl(result.pageSize) +
      '<p class="meta roster-select-note">Selection stays while you change pages. Nothing is emailed or charged.</p>' +
      bulkBar + '</div>';
  }

  function familyById(id) {
    var found = null;
    (built().families || []).forEach(function (fam) { if (fam.id === id) found = fam; });
    return found;
  }

  function membersOf(familyId) {
    if (!familyId) return [];
    return built().members.filter(function (member) { return member.familyId === familyId; });
  }

  function familyIdOf(member, ui) {
    if (!member) return '';
    var links = ui && ui.familyLinks;
    if (links && Object.prototype.hasOwnProperty.call(links, member.id)) return links[member.id] || '';
    var cached = built().byId[member.id];
    if (cached) return cached.familyId || '';
    return member.familyId || '';
  }

  function setFamilyId(member, ui, familyId) {
    var next = familyId || '';
    var cached = built().byId[member.id];
    if (cached) cached.familyId = next;
    member.familyId = next;
    if (!ui) return;
    ui.familyLinks = ui.familyLinks || {};
    if (next) ui.familyLinks[member.id] = next;
    else delete ui.familyLinks[member.id];
  }

  function familyView(fam) {
    var members = membersOf(fam.id).slice().sort(function (a, b) {
      return a.first.localeCompare(b.first) || a.last.localeCompare(b.last) || a.id.localeCompare(b.id);
    });
    var schools = {};
    members.forEach(function (member) { schools[member.school] = schoolName(built().config, member.school); });
    var schoolIds = Object.keys(schools);
    var label = schoolIds.length === 1 ? schools[schoolIds[0]] : (schoolIds.length ? 'Multiple schools' : schoolName(built().config, fam.school));
    return {
      id: fam.id,
      name: fam.name,
      school: schoolIds.length === 1 ? schoolIds[0] : fam.school,
      schoolName: label,
      memberCount: members.length,
      guardianName: fam.guardian ? fam.guardian.first + ' ' + fam.guardian.last : '',
      members: members,
    };
  }

  function listFamilies(opts) {
    opts = opts || {};
    var query = String(opts.query || '').trim().toLowerCase();
    var rows = (built().families || []).map(familyView).filter(function (fam) {
      if (!fam.memberCount) return false;
      if (opts.sessionId && !fam.members.some(function (member) { return member.nmaSession === opts.sessionId; })) return false;
      if (!fam.members.some(function (member) { return schoolOk(member, opts.school); })) return false;
      if (opts.program && opts.program !== 'all' && !fam.members.some(function (member) { return programOk(member, opts.program); })) return false;
      if (!query) return true;
      if (fam.name.toLowerCase().indexOf(query) >= 0) return true;
      if (fam.guardianName && fam.guardianName.toLowerCase().indexOf(query) >= 0) return true;
      return fam.members.some(function (member) {
        return (member.first + ' ' + member.last).toLowerCase().indexOf(query) >= 0;
      });
    });
    rows.sort(function (a, b) { return a.name.localeCompare(b.name) || a.id.localeCompare(b.id); });
    var pageSize = pageSizeOf(opts.pageSize == null ? PAGE_SIZE : opts.pageSize);
    var showAll = pageSize === 'all';
    var size = showAll ? Math.max(rows.length, 1) : pageSize;
    var pages = showAll ? 1 : Math.max(1, Math.ceil(rows.length / size));
    var page = showAll ? 1 : Math.min(pages, Math.max(1, opts.page || 1));
    var start = showAll ? 0 : (page - 1) * size;
    var visible = showAll ? rows.slice() : rows.slice(start, start + size);
    return {
      rows: visible,
      matches: rows.length,
      page: page,
      pages: pages,
      pageSize: showAll ? 'all' : size,
      from: rows.length ? start + 1 : 0,
      to: showAll ? rows.length : Math.min(rows.length, start + size),
    };
  }

  function familyBlock(fam, open) {
    var meta = fam.memberCount + (fam.memberCount === 1 ? ' member' : ' members') + ' · ' + fam.schoolName;
    if (fam.guardianName) meta += ' · ' + fam.guardianName;
    var people = open ? '<div class="family-members">' + fam.members.map(function (member) {
      var place = schoolName(built().config, member.school);
      return '<button type="button" class="rowbtn roster-row" data-act="open" data-id="' + esc(member.id) + '">' +
        '<span class="avatar"><span class="face">' + esc(member.first.slice(0, 1)) + '</span></span>' +
        '<span><strong>' + esc(member.first + ' ' + member.last) + '</strong><span class="meta">' + esc(member.programLabel + ' · ' + place) + '</span></span></button>';
    }).join('') + '</div>' : '';
    return '<article class="family-block">' +
      '<button type="button" class="rowbtn roster-row" data-act="family-open" data-id="' + esc(fam.id) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="avatar"><span class="face">' + esc(fam.name.slice(0, 1)) + '</span></span>' +
      '<span><strong>' + esc(fam.name) + '</strong><span class="meta">' + esc(meta) + '</span></span></button>' +
      people + '</article>';
  }

  function profileFamilyHtml(member, ui) {
    if (!member || !member.id) return '';
    ui = ui || {};
    var familyId = familyIdOf(member, ui);
    var fam = familyId ? familyById(familyId) : null;
    var view = fam ? familyView(fam) : null;
    var others = view ? view.members.filter(function (row) { return row.id !== member.id; }) : [];
    var heading = view
      ? '<div class="card"><strong>' + esc(view.name) + '</strong><p class="meta">' + esc(view.memberCount + (view.memberCount === 1 ? ' member' : ' members') + ' · ' + view.schoolName + (view.guardianName ? ' · ' + view.guardianName : '')) + '</p></div>'
      : '<p class="quiet">Not in a family yet.</p>';
    var links = others.length ? '<div class="stack">' + others.map(function (row) {
      var place = schoolName(built().config, row.school);
      return '<button type="button" class="rowbtn" data-act="open" data-id="' + esc(row.id) + '"><span><strong>' + esc(row.first + ' ' + row.last) + '</strong><span class="meta">' + esc(row.programLabel + ' · ' + place) + '</span></span></button>';
    }).join('') + '</div>' : (view ? '<p class="meta">No other members in this family.</p>' : '');
    var confirm = '';
    if (ui.familyConfirm === member.id && view) {
      confirm = '<div class="card" role="alert"><strong>Remove ' + esc(member.first + ' ' + member.last) + ' from ' + esc(view.name) + '?</strong><p>The member stays on file. This only unlinks them.</p>' +
        '<button type="button" class="big primary" data-act="family-remove-confirm" data-id="' + esc(member.id) + '">Confirm remove</button>' +
        '<button type="button" class="big" data-act="family-confirm-cancel">Cancel</button></div>';
    }
    var picker = '';
    if (ui.familyPicker === member.id) {
      var q = String(ui.familyQuery || '').trim();
      var matches = q ? listFamilies({ query: q, school: 'all', program: 'all', page: 1, pageSize: 'all' }).rows.filter(function (row) {
        return row.id !== familyId;
      }).slice(0, 8) : [];
      var choices = !q
        ? '<p class="meta">Type a family or member name.</p>'
        : (matches.length ? matches.map(function (row) {
          var line = row.memberCount + (row.memberCount === 1 ? ' member' : ' members') + ' · ' + row.schoolName;
          if (row.guardianName) line += ' · ' + row.guardianName;
          return '<button type="button" class="rowbtn" data-act="family-link" data-id="' + esc(row.id) + '" data-member="' + esc(member.id) + '"><span><strong>' + esc(row.name) + '</strong><span class="meta">' + esc(line) + '</span></span></button>';
        }).join('') : '<p class="quiet">No family matches.</p>');
      picker = '<div class="family-pick"><label>Search families<input id="family-find" placeholder="Family or member name" value="' + esc(q) + '"></label><div class="stack">' + choices + '</div></div>';
    }
    var remove = view
      ? '<button type="button" class="textbtn" data-act="family-remove" data-id="' + esc(member.id) + '">Remove from family</button>'
      : '';
    return '<section class="family-section" aria-label="Family"><h2>Family</h2>' + heading + links + confirm +
      '<div class="family-actions">' +
      '<button type="button" class="big" data-act="family-picker" data-id="' + esc(member.id) + '">' + (ui.familyPicker === member.id ? 'Hide family search' : 'Link to a family') + '</button>' +
      picker +
      '<button type="button" class="big" data-act="family-create" data-id="' + esc(member.id) + '">Create a new family</button>' +
      remove + '</div></section>';
  }

  function note(ui, tone, text) {
    if (ui) ui.toast = { tone: tone, text: text };
  }

  function stashFamilyWrite(ui, write) {
    if (ui) ui.familyWrite = write;
  }

  function familyRequest(write) {
    if (!write || !UUID_RE.test(String(write.memberId || ''))) return null;
    if (write.op !== 'link' && write.op !== 'move' && write.op !== 'unlink') return null;
    var body = { op: write.op, memberId: write.memberId };
    if (write.op === 'unlink') body.confirm = true;
    else body.householdId = write.householdId || '';
    return { path: '/v1/profile/household', body: body };
  }

  function membersHtml(ui) {
    ui = ui || {};
    var school = ui.rosterSchool || 'all';
    var program = ui.program || 'all';
    var result = filterMembers({
      school: school,
      program: program,
      query: ui.query || '',
      sessionId: ui.sessionId || '',
      page: ui.rosterPage || 1,
      pageSize: ui.rosterPageSize || PAGE_SIZE,
      legacyOnly: !!ui.legacyOnly,
    });
    var picked = selectedMap(ui);
    var brands = brandsFor(school);
    var counts = result.counts;
    var schools = built().config.schools;
    var schoolChips = chip('roster-school', 'all', 'All schools', programCounts(built().members).all, school === 'all') +
      chip('roster-school', 'lvlup', 'All LVLUP schools', programCounts(built().members.filter(function (member) { return isLvlup(member.school); })).all, school === 'lvlup');
    Object.keys(schools).forEach(function (id) {
      var count = built().members.filter(function (member) { return member.status === 'active' && member.school === id; }).length;
      schoolChips += chip('roster-school', id, schools[id].name, count, school === id);
    });
    var programChips = '';
    if (brands.lvlup) {
      programChips += '<div class="count-filters" role="group" aria-label="LVLUP programs">' +
        chip('program', 'tkd', 'Active TKD', counts.tkd, program === 'tkd') +
        chip('program', 'fitboxing', 'Active Fitboxing', counts.fitboxing, program === 'fitboxing') +
        chip('program', 'both', 'TKD + Fitboxing', counts.both, program === 'both') +
        '</div>';
    }
    if (brands.goninja) {
      programChips += '<div class="count-filters" role="group" aria-label="Go Ninja programs">' +
        chip('program', 'movement', 'Movement Academy', counts.movement, program === 'movement') +
        chip('program', 'afterschool', 'After School', counts.afterschool, program === 'afterschool') +
        chip('program', 'both-ninja', 'Movement + After School', counts.bothNinja, program === 'both-ninja') +
        '</div>';
    }
    var allChip = '<div class="count-filters" role="group" aria-label="All active members">' +
      chip('program', 'all', 'All', counts.all, !ui.sessionId && program === 'all') +
      (counts.frozen ? chip('program', 'frozen', 'Frozen', counts.frozen, program === 'frozen') : '') +
      '</div>';
    var notes = [];
    if (brands.goninja && counts.waitlist) notes.push(counts.waitlist + ' on the 2027-28 after school waitlist, included in Movement Academy');
    if (counts.none) notes.push(counts.none + ' with no program on file, included in All');
    if (counts.frozen) notes.push(counts.frozen + ' frozen, not in the active counts');

    // Collapse the school/program filter chips behind a Filters button, with a one-line
    // summary of the current selection. The chips live in a panel that opens on click.
    var PROGRAM_LABELS = { all: 'All members', tkd: 'Active TKD', fitboxing: 'Active Fitboxing', both: 'TKD + Fitboxing', movement: 'Movement Academy', afterschool: 'After School', 'both-ninja': 'Movement + After School', frozen: 'Frozen' };
    var schoolName = school === 'all' ? 'All schools' : school === 'lvlup' ? 'All LVLUP schools' : (schools[school] && schools[school].name) || school;
    var programName = PROGRAM_LABELS[program] || 'All members';
    var familiesOn = ui.rosterLens === 'families';
    var famResult = familiesOn ? listFamilies({
      school: school,
      program: program,
      query: ui.query || '',
      sessionId: ui.sessionId || '',
      page: ui.rosterPage || 1,
      pageSize: ui.rosterPageSize || PAGE_SIZE,
    }) : null;
    var legacyOn = !!ui.legacyOnly;
    var activeCount = (school !== 'all' ? 1 : 0) + (program !== 'all' ? 1 : 0) + (legacyOn ? 1 : 0);
    var summary = familiesOn
      ? schoolName + ' · Families (' + famResult.matches + ')'
      : schoolName + ' · ' + programName + (legacyOn ? ' · Legacy' : '') + ' (' + result.matches + ')';
    var funnel = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon></svg>';
    var familiesBtn = '<button type="button" class="chip roster-families' + (familiesOn ? ' on' : '') + '" data-act="roster-lens" data-id="families" aria-pressed="' + (familiesOn ? 'true' : 'false') + '">Families</button>';
    var filterBar = '<div class="roster-filterbar">' +
      '<button type="button" class="roster-filter-btn' + (ui.filtersOpen ? ' open' : '') + (activeCount ? ' active' : '') + '" data-act="filters-toggle" aria-expanded="' + (ui.filtersOpen ? 'true' : 'false') + '">' +
        '<span class="rf-icon">' + funnel + '</span><span class="rf-label">Filters</span>' +
        (activeCount ? '<span class="rf-badge">' + activeCount + '</span>' : '') +
        '<span class="rf-summary">' + esc(summary) + '</span>' +
        '<span class="rf-chev" aria-hidden="true">▾</span>' +
      '</button>' +
      '<button type="button" class="chip roster-legacy' + (legacyOn ? ' on' : '') + '" data-act="legacy-only" aria-pressed="' + (legacyOn ? 'true' : 'false') + '">Legacy</button>' +
      familiesBtn +
      (activeCount ? '<button type="button" class="rf-clear" data-act="filters-clear">Clear</button>' : '') +
    '</div>';
    var filterPanel = ui.filtersOpen
      ? '<div class="roster-filterpanel">' +
          '<div class="rf-group"><div class="rf-group-k">School</div><div class="count-filters" role="group" aria-label="School">' + schoolChips + '</div></div>' +
          '<div class="rf-group"><div class="rf-group-k">Program</div><div id="program-filters">' + programChips + allChip + '</div></div>' +
          (notes.length ? '<p class="meta">' + esc(notes.join(' · ')) + '</p>' : '') +
        '</div>'
      : '';
    var session = ui.sessionId ? nmaSession(ui.sessionId) : null;
    var sessionNote = session
      ? '<div class="note">Showing ' + session.memberIds.length + ' enrolled in ' + esc(sessionTitle(session)) + ' at ' + esc(session.schoolName) + '. <button type="button" class="textbtn" data-act="session-clear">Show the full list</button></div>'
      : '';
    function pageBar(pageResult) {
      return '<div class="page-bar"><button type="button" class="big" data-act="roster-page" data-page="prev"' + (pageResult.page <= 1 ? ' disabled' : '') + '>Previous</button>' +
        '<span>' + pageResult.from + '–' + pageResult.to + ' of ' + pageResult.matches + '</span>' +
        '<button type="button" class="big" data-act="roster-page" data-page="next"' + (pageResult.page >= pageResult.pages ? ' disabled' : '') + '>Next</button></div>';
    }
    var shown = familiesOn ? famResult : result;
    var pager = pageBar(shown);
    var searchLabel = familiesOn ? '🔎 Find a family' : '🔎 Find a student';
    var searchHint = familiesOn ? 'Search families or members' : 'Search by name';
    var lede = familiesOn
      ? 'Families group the sample members. Tap a family to see everyone in it. Search matches family names and member names.'
      : 'Active counts match the Nov 30, 2026 snapshot. Names are generated samples. Frozen and canceled members are not in the active counts.';
    var tools = familiesOn ? '' : rosterTools(ui, result);
    var list = familiesOn
      ? (famResult.rows.length ? '<div class="stack">' + famResult.rows.map(function (fam) { return familyBlock(fam, ui.familyOpen === fam.id); }).join('') + '</div>' : '<p class="quiet">No families match.</p>')
      : '<div class="stack">' + (result.rows.length ? result.rows.map(function (member) { return memberRow(member, !!picked[member.id]); }).join('') : '<p class="quiet">No one in this view.</p>') + '</div>';
    var foot = familiesOn ? '' : '<div class="roster-tools roster-tools-foot">' + linesControl(result.pageSize) + '</div>';
    return banner() + '<section id="member-roster" aria-label="' + (familiesOn ? 'Families' : 'Members') + '"><h1>Members</h1>' +
      '<p class="lede">' + lede + '</p>' +
      '<label class="roster-search">' + searchLabel + '<input id="people-q" placeholder="' + searchHint + '" value="' + esc(ui.query || '') + '"></label>' +
      filterBar +
      filterPanel +
      sessionNote +
      tools +
      pager +
      list +
      pager +
      foot + '</section>';
  }

  function sessionTitle(session) {
    return 'Ages ' + session.ages + (session.day ? ' ' + session.day : '');
  }

  function nmaSession(id) {
    var board = nmaBoard('2026-11-30', 'all');
    var all = board.current.concat(board.upcoming, board.past);
    var found = null;
    all.forEach(function (session) { if (session.id === id) found = session; });
    return found;
  }

  function legend(weeks) {
    var seen = {};
    var items = [];
    weeks.forEach(function (week) {
      week.segments.forEach(function (segment) {
        if (seen[segment.school]) return;
        seen[segment.school] = true;
        items.push('<li><i style="background:' + segment.color + '"></i>' + esc(schoolName(built().config, segment.school) + ' · ' + segment.name) + '</li>');
      });
    });
    return '<ul class="camp-legend">' + items.join('') + '</ul>';
  }

  function campHtml(ui) {
    ui = ui || {};
    var school = ui.campSchool || 'all';
    var report = campReport(school);
    var config = built().config;
    var filters = [['all', 'All schools'], ['lvlup', 'All LVLUP schools'], ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona'], ['waunakee', 'Waunakee'], ['verona', 'Verona'], ['eastmad', 'East Madison']];
    var chips = filters.map(function (row) {
      return '<button type="button" class="chip' + (school === row[0] ? ' on' : '') + '" data-act="camp-school" data-id="' + row[0] + '" aria-pressed="' + (school === row[0] ? 'true' : 'false') + '">' + esc(row[1]) + '</button>';
    }).join('');
    var max = report.max || 1;
    var cols = report.weeks.map(function (week) {
      var segs = week.segments.map(function (segment) {
        var height = Math.max(4, Math.round((segment.count / max) * 150));
        return '<span class="camp-seg" style="height:' + height + 'px;background:' + segment.color + '" title="' + esc(segment.name + ' ' + segment.count) + '"></span>';
      }).join('');
      return '<div class="camp-col"><strong class="camp-num">' + week.total + '</strong><div class="camp-stack">' + segs + '</div><span class="camp-label">' + esc(week.label) + '</span></div>';
    }).join('');
    var head = '<tr><th>Week</th>' + report.groups.map(function (group) {
      return '<th>' + esc(group.schoolName + ' ' + group.name) + '</th>';
    }).join('') + '<th>Total</th></tr>';
    var body = report.weeks.map(function (week) {
      var cells = report.groups.map(function (group) {
        var found = group.weeks.filter(function (row) { return row.id === week.id; })[0];
        return '<td>' + (found ? found.count : 0) + '</td>';
      }).join('');
      return '<tr><th scope="row">' + esc(week.label) + '</th>' + cells + '<td>' + week.total + '</td></tr>';
    }).join('');
    var cards = report.groups.map(function (group) {
      var unique = group.unique.status === 'known' ? String(group.unique.count) : 'pending';
      return '<article class="card"><h3>' + esc(group.schoolName + ' · ' + group.name) + '</h3>' +
        '<p><strong>' + unique + '</strong> unique campers · <strong>' + group.camperWeeks + '</strong> camper-weeks</p></article>';
    }).join('');
    var totalUnique = report.unique.status === 'known'
      ? report.unique.count + (report.unique.approx ? ' <span class="approx">approx</span>' : '')
      : 'pending';
    var kidWord = report.overlap === 1 ? 'kid' : 'kids';
    var overlap = report.unique.status === 'known' && report.overlap > 0
      ? '<p class="meta">Approx. ' + report.overlap + ' ' + kidWord + ' attended two places, so this total is not the sum of the schools.</p>'
      : '';
    return banner() + '<section id="camp-report" aria-label="Summer Camp 2026"><h1>Summer Camp 2026</h1>' +
      '<p class="lede">Booked camper-weeks from the Nov 30, 2026 snapshot. Unique campers are counted from the sample bookings.</p>' +
      '<div class="count-filters" role="group" aria-label="Camp school">' + chips + '</div>' +
      '<div class="kpis"><div class="kpi"><span>Camper-weeks</span><strong>' + report.camperWeeks + '</strong></div>' +
      '<div class="kpi"><span>Unique campers</span><strong>' + totalUnique + '</strong></div></div>' +
      overlap +
      '<div class="camp-scroll"><div class="camp-chart" role="img" aria-label="Weekly booked camper-weeks">' + cols + '</div></div>' +
      legend(report.weeks) +
      '<div class="camp-table-wrap"><table class="count-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>' +
      cards +
      '<p class="meta">DeForest has no summer camp row in this snapshot. ' + config.camps.totalCamperWeeks + ' camper-weeks across every school.</p></section>';
  }

  function nmaCard(session) {
    var title = sessionTitle(session);
    var when = session.datesUnknown ? 'Dates were not in the snapshot. This enrollment is expired.' : session.label;
    var ratio = session.capacity ? session.enrolled + ' of ' + session.capacity : session.enrolled + ' enrolled';
    var width = session.capacity ? Math.round((session.enrolled / session.capacity) * 100) : 0;
    var bar = session.capacity
      ? '<div class="bar" role="img" aria-label="' + esc(ratio) + '"><span style="width:' + width + '%"></span></div>'
      : '<p class="meta">Capacity was not in the snapshot.</p>';
    return '<article class="card nma-card"><h3>' + esc(title) + '</h3><p class="meta">' + esc(session.schoolName + ' · ' + when) + '</p>' +
      '<button type="button" class="textbtn" data-act="nma-open" data-id="' + esc(session.id) + '" data-school="' + esc(session.school) + '">' + esc(ratio) + '</button>' +
      bar + '</article>';
  }

  function nmaGroup(title, sessions, empty) {
    var enrolled = sessions.reduce(function (total, session) { return total + session.enrolled; }, 0);
    var body = sessions.length ? sessions.map(nmaCard).join('') : '<p class="quiet">' + empty + '</p>';
    var total = sessions.length ? '<p class="meta">' + enrolled + ' enrolled</p>' : '';
    return '<section><h2>' + title + '</h2>' + total + body + '</section>';
  }

  function nmaHtml(ui, today) {
    var board = nmaBoard(today || '2026-11-30', 'all');
    return banner() + '<section id="nma-board" aria-label="Ninja Movement Academy"><h1>Ninja Movement Academy</h1>' +
      '<p class="lede">Sessions are current, upcoming, or past by comparing their dates with today. A count opens the sample members enrolled in that session.</p>' +
      nmaGroup('Current', board.current, 'No session is running today.') +
      nmaGroup('Upcoming', board.upcoming, 'No upcoming session.') +
      nmaGroup('Past', board.past, 'No expired session.') +
      '</section>';
  }

  function scopeSchools(scope) {
    var ids = Object.keys(built().config.schools);
    if (!scope || scope === 'all') return ids;
    if (scope === 'lvlup') return ids.filter(isLvlup);
    return ids.filter(function (id) { return id === scope; });
  }

  function homeHtml(scope, today) {
    var config = built().config;
    var schools = scopeSchools(scope);
    var members = built().members.filter(function (member) {
      return schools.indexOf(member.school) >= 0;
    });
    var counts = programCounts(members);
    var brands = { lvlup: false, goninja: false };
    schools.forEach(function (id) {
      if (isLvlup(id)) brands.lvlup = true;
      else brands.goninja = true;
    });
    var schoolTiles = schools.map(function (id) {
      var count = members.filter(function (member) { return member.status === 'active' && member.school === id; }).length;
      return '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-school="' + esc(id) + '"><span>' + esc(schoolName(config, id)) + '</span><strong>' + count + '</strong></button>';
    }).join('');
    var lvlupTotal = '';
    if (!scope || scope === 'all') {
      lvlupTotal = '<p class="meta">LVLUP ' + config.lvlupActive + ' active. Go Ninja is separate.</p>';
    }
    var programs = '';
    if (brands.lvlup) {
      programs += '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-program="tkd" data-school="' + esc(scope || 'all') + '"><span>Active TKD</span><strong>' + counts.tkd + '</strong></button>' +
        '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-program="fitboxing" data-school="' + esc(scope || 'all') + '"><span>Active Fitboxing</span><strong>' + counts.fitboxing + '</strong></button>' +
        '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-program="both" data-school="' + esc(scope || 'all') + '"><span>TKD + Fitboxing</span><strong>' + counts.both + '</strong></button>';
    }
    if (brands.goninja) {
      programs += '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-program="movement" data-school="' + esc(scope || 'all') + '"><span>Movement Academy</span><strong>' + counts.movement + '</strong></button>' +
        '<button type="button" class="kpi" data-act="snapshot-open" data-view="members" data-program="afterschool" data-school="' + esc(scope || 'all') + '"><span>After School</span><strong>' + counts.afterschool + '</strong></button>';
    }
    var camp = campReport(scope && scope !== 'all' ? scope : 'all');
    var campUnique = camp.unique.status === 'known'
      ? camp.unique.count + (camp.unique.approx ? ' <span class="approx">approx</span>' : '')
      : 'pending';
    var academy = nmaBoard(today || config.asOf, scope || 'all');
    var enrolled = academy.upcoming.reduce(function (total, session) { return total + session.enrolled; }, 0);
    var logos = '';
    if (brands.lvlup) logos += '<img class="pulse-logo" src="../../images/lvlup-logo.png" alt="LVLUP Martial Arts">';
    if (brands.goninja) logos += '<img class="pulse-logo" src="../../images/goninja-logo.png" alt="Go Ninja">';
    return '<section id="membership-snapshot" class="snapshot" aria-label="Membership snapshot"><div class="vital-brand">' + logos + '</div>' +
      banner() +
      '<h2>Active by school</h2>' + lvlupTotal +
      '<div class="kpis">' + schoolTiles + '</div>' +
      '<h2>Programs</h2><div class="kpis">' + programs + '</div>' +
      '<div class="kpis">' +
      '<button type="button" class="kpi" data-act="snapshot-open" data-view="camp" data-school="' + esc(scope && scope !== 'all' ? scope : 'all') + '"><span>Camper-weeks</span><strong>' + camp.camperWeeks + '</strong></button>' +
      '<button type="button" class="kpi" data-act="snapshot-open" data-view="camp" data-school="' + esc(scope && scope !== 'all' ? scope : 'all') + '"><span>Unique campers</span><strong>' + campUnique + '</strong></button>' +
      '<button type="button" class="kpi" data-act="snapshot-open" data-view="academy"><span>NMA upcoming</span><strong>' + enrolled + '</strong></button>' +
      '</div></section>';
  }

  function handle(act, el, ui) {
    if (!ui || !el) return false;
    function go(view) {
      ui.tab = 'people';
      ui.peopleView = view;
      if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', '#' + view);
    }
    if (act === 'filters-toggle') {
      ui.filtersOpen = !ui.filtersOpen;
      return true;
    }
    if (act === 'filters-clear') {
      ui.rosterSchool = 'all';
      ui.program = 'all';
      ui.legacyOnly = false;
      ui.sessionId = '';
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'legacy-only') {
      ui.legacyOnly = !ui.legacyOnly;
      ui.rosterLens = '';
      ui.sessionId = '';
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'roster-school') {
      ui.rosterSchool = el.getAttribute('data-id') || 'all';
      ui.program = 'all';
      ui.sessionId = '';
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'program') {
      ui.program = el.getAttribute('data-id') || 'all';
      ui.sessionId = '';
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'roster-page') {
      var dir = el.getAttribute('data-page') === 'prev' ? -1 : 1;
      ui.rosterPage = Math.max(1, (ui.rosterPage || 1) + dir);
      return true;
    }
    if (act === 'roster-page-size') {
      var raw = el.value != null ? el.value : '';
      ui.rosterPageSize = pageSizeOf(raw);
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'roster-pick') {
      var pickId = el.getAttribute('data-id') || '';
      if (!pickId) return true;
      var picks = selectedMap(ui);
      if (el.checked) picks[pickId] = true;
      else delete picks[pickId];
      return true;
    }
    if (act === 'roster-select-page') {
      var pageRows = filterMembers({
        school: ui.rosterSchool || 'all',
        program: ui.program || 'all',
        query: ui.query || '',
        sessionId: ui.sessionId || '',
        page: ui.rosterPage || 1,
        pageSize: ui.rosterPageSize || PAGE_SIZE,
        legacyOnly: !!ui.legacyOnly,
      }).rows;
      var pagePicks = selectedMap(ui);
      pageRows.forEach(function (member) {
        if (el.checked) pagePicks[member.id] = true;
        else delete pagePicks[member.id];
      });
      return true;
    }
    if (act === 'roster-clear') {
      ui.rosterSelected = {};
      return true;
    }
    if (act === 'legacy-school') {
      ui.legacySchool = el.getAttribute('data-id') || 'all';
      return true;
    }
    if (act === 'camp-school') {
      ui.campSchool = el.getAttribute('data-id') || 'all';
      return true;
    }
    if (act === 'session-clear') {
      ui.sessionId = '';
      ui.rosterPage = 1;
      return true;
    }
    if (act === 'snapshot-open') {
      var view = el.getAttribute('data-view') || 'members';
      var next = view === 'camp' ? 'camp' : view === 'academy' ? 'academy' : 'members';
      if (el.getAttribute('data-school')) {
        if (next === 'camp') ui.campSchool = el.getAttribute('data-school');
        else ui.rosterSchool = el.getAttribute('data-school');
      }
      if (next === 'members') {
        ui.program = el.getAttribute('data-program') || 'all';
        ui.sessionId = '';
        ui.rosterPage = 1;
      }
      go(next);
      return true;
    }
    if (act === 'nma-open') {
      ui.sessionId = el.getAttribute('data-id') || '';
      ui.rosterSchool = el.getAttribute('data-school') || ui.rosterSchool || 'all';
      ui.program = 'all';
      ui.rosterPage = 1;
      go('members');
      return true;
    }
    if (act === 'roster-lens') {
      var lens = el.getAttribute('data-id') || '';
      ui.rosterLens = ui.rosterLens === lens ? '' : lens;
      ui.rosterPage = 1;
      ui.familyOpen = '';
      ui.familyPicker = '';
      ui.familyConfirm = '';
      return true;
    }
    if (act === 'family-open') {
      var opened = el.getAttribute('data-id') || '';
      ui.familyOpen = ui.familyOpen === opened ? '' : opened;
      return true;
    }
    if (act === 'family-picker') {
      var pickFor = el.getAttribute('data-id') || '';
      ui.familyPicker = ui.familyPicker === pickFor ? '' : pickFor;
      ui.familyQuery = '';
      ui.familyConfirm = '';
      return true;
    }
    if (act === 'family-confirm-cancel') {
      ui.familyConfirm = '';
      return true;
    }
    if (act === 'family-link') {
      var targetId = el.getAttribute('data-id') || '';
      var linkId = el.getAttribute('data-member') || '';
      var linkMember = built().byId[linkId];
      var target = familyById(targetId);
      if (!linkMember || !target) { note(ui, 'bad', 'That family is not on file.'); return true; }
      var previous = familyIdOf(linkMember, ui);
      if (previous === targetId) { note(ui, 'bad', 'They are already in this family.'); return true; }
      stashFamilyWrite(ui, { op: previous ? 'move' : 'link', memberId: linkId, householdId: targetId });
      setFamilyId(linkMember, ui, targetId);
      ui.familyPicker = '';
      ui.familyQuery = '';
      ui.familyOpen = targetId;
      note(ui, 'ok', 'Linked in this preview. Nothing was written to the studio database.');
      return true;
    }
    if (act === 'family-create') {
      var createId = el.getAttribute('data-id') || '';
      var createMember = built().byId[createId];
      if (!createMember) { note(ui, 'bad', 'That member is not on file.'); return true; }
      var created = {
        id: 'fam-new-' + String((built().families || []).length + 1).padStart(3, '0'),
        name: createMember.first + ' ' + createMember.last + ' family',
        school: createMember.school,
        guardian: null,
      };
      built().families.push(created);
      setFamilyId(createMember, ui, created.id);
      ui.familyPicker = '';
      ui.familyOpen = created.id;
      ui.rosterLens = 'families';
      note(ui, 'ok', 'New family saved in this preview. Nothing was written to the studio database.');
      return true;
    }
    if (act === 'family-remove') {
      var removeId = el.getAttribute('data-id') || '';
      var removeMember = built().byId[removeId];
      if (!removeMember || !familyIdOf(removeMember, ui)) { note(ui, 'bad', 'They are not in a family.'); return true; }
      ui.familyConfirm = removeId;
      return true;
    }
    if (act === 'family-remove-confirm') {
      var confirmId = el.getAttribute('data-id') || '';
      var confirmMember = built().byId[confirmId];
      if (!confirmMember || !familyIdOf(confirmMember, ui)) { note(ui, 'bad', 'They are not in a family.'); return true; }
      stashFamilyWrite(ui, { op: 'unlink', memberId: confirmId, confirm: true });
      setFamilyId(confirmMember, ui, '');
      ui.familyConfirm = '';
      note(ui, 'ok', 'Removed from the family. The member stays on file.');
      return true;
    }
    return false;
  }

  function legacyStudentButton(row) {
    var place = schoolName(built().config, row.school);
    var status = row.status === 'frozen' ? ' · Frozen' : '';
    return '<button type="button" class="rowbtn" data-act="open" data-id="' + esc(row.memberId) + '">' +
      '<span><strong>' + esc(row.first + ' ' + row.last) + '</strong>' +
      '<span class="meta">' + esc(place + status) + '</span></span></button>';
  }

  function legacyGroup(title, rows, marker) {
    var body = rows.length
      ? '<div class="stack">' + rows.map(legacyStudentButton).join('') + '</div>'
      : '<p class="quiet">No one in this group.</p>';
    return '<section class="card" ' + marker + '><h2>' + esc(title) + ' <span class="meta">' + rows.length + '</span></h2>' + body + '</section>';
  }

  function legacyRosterHtml(ui) {
    ui = ui || {};
    var school = ui.legacySchool || 'all';
    var schools = built().config.schools;
    var chips = '<button type="button" class="chip' + (school === 'all' ? ' on' : '') + '" data-act="legacy-school" data-id="all">All schools</button>';
    Object.keys(schools).forEach(function (id) {
      chips += '<button type="button" class="chip' + (school === id ? ' on' : '') + '" data-act="legacy-school" data-id="' + esc(id) + '">' + esc(schools[id].name) + '</button>';
    });
    var rows = legacyPractice().filter(function (row) {
      return school === 'all' || row.school === school;
    });
    var byLevel = '';
    var n;
    for (n = 9; n >= 1; n--) {
      var at = rows.filter(function (row) { return row.level === n; });
      byLevel += legacyGroup('Level ' + n + ' · ' + LEGACY_JOBS[n], at, 'data-legacy-level="' + n + '"');
    }
    byLevel += legacyGroup('Unassigned', rows.filter(function (row) { return row.level == null; }), 'data-legacy-level="none"');
    var byCollar = LEGACY_COLLARS_HIGH.map(function (collar) {
      return legacyGroup(collar.name, rows.filter(function (row) { return row.collarKey === collar.key; }), 'data-legacy-collar="' + collar.key + '"');
    }).join('') + legacyGroup('Unassigned', rows.filter(function (row) { return !row.collarKey; }), 'data-legacy-collar="none"');
    return banner() + '<section id="legacy-roster" aria-label="Legacy roster"><h1>Legacy roster</h1>' +
      '<p class="lede">Practice roster. Levels run from 9 down to 1. Collars follow the portal, highest first: Black, Black/Red/Black, Red/Black, Red. A student with no level or collar is Unassigned.</p>' +
      '<div class="count-filters" role="group" aria-label="School">' + chips + '</div>' +
      '<h2>By level</h2>' + byLevel +
      '<h2>By collar</h2>' + byCollar +
      '</section>';
  }

  var api = {
    PAGE_SIZE: PAGE_SIZE,
    LINE_OPTIONS: LINE_OPTIONS,
    generate: generate,
    uniqueFromBookings: uniqueFromBookings,
    members: function () { return built().members; },
    member: function (id) { return built().byId[id] || null; },
    selectedMembers: function (ui) {
      var map = (ui && ui.rosterSelected) || {};
      var byId = built().byId;
      return Object.keys(map).filter(function (id) { return map[id]; })
        .map(function (id) { return byId[id]; }).filter(Boolean);
    },
    bookings: function () { return built().bookings; },
    counts: function () { return built().config; },
    filterMembers: filterMembers,
    families: function () { return built().families; },
    listFamilies: listFamilies,
    profileFamilyHtml: profileFamilyHtml,
    familyRequest: familyRequest,
    programCounts: programCounts,
    campReport: campReport,
    nmaBoard: nmaBoard,
    sessionBucket: sessionBucket,
    homeHtml: homeHtml,
    membersHtml: membersHtml,
    legacyPractice: legacyPractice,
    legacyRosterHtml: legacyRosterHtml,
    paymentBadges: paymentBadges,
    campHtml: campHtml,
    nmaHtml: nmaHtml,
    handle: handle,
  };
  root.CrmSampleRoster = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
