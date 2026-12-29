/* Members as one table: search, ready lists, sorting, and what to do with the list. See HOOKS.md.
 * The whole school is loaded once, and everything after that happens here, so typing and sorting never wait.
 * Text and Email only open the CRM's message box with these people in it. Nothing is sent from this file. */
(function (root) {
  var STEP = 60;      // rows drawn at a time. More come while scrolling
  var FRESH = 30000;  // a list older than this is read again when the page is opened
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var at = fresh();

  function fresh() { return { school: '', seq: 0, asked: 0, data: null, gone: null, cards: null, next: null, cardsError: false, lateError: false, error: '', goneError: '', loading: false, view: '', q: '', wide: '', sort: '', down: false, shown: STEP, picked: {}, box: null, ctx: null }; }

  /* ---- the lists ---- */

  function here(row) { return row.status !== 'cancelled' && row.status !== 'inactive'; }
  /** [address, words, which rows]. The four lists people ask for every week stand by themselves. */
  /** Active is who trains today, as Today counts them: the server says it with `training`. An older server, and Go Ninja, go by the file. */
  function active(row) { return row.training === undefined ? row.status === 'active' : row.training === true; }
  var LISTS = [
    ['', 'Active', active],
    ['trial', 'Trial', function (row) { return row.status === 'trial' && row.training !== true; }],
    ['on-hold', 'On hold', function (row) { return row.status === 'hold'; }],
    ['leaving', 'Leaving', function (row) { return here(row) && !!row.leavingOn; }],
    ['canceled', 'Canceled', function (row) { return !here(row); }],
    ['away', 'Away 14 days', function (row) { return row.awayDays > 0; }, 'ready'],
    ['no-class', 'No class on record', function (row) { return row.noClass === true; }, 'ready'],
    // Active on file, and on no membership that trains today: no membership, a freeze, or a last day that has passed. Today does not count them.
    ['not-training', 'Not training now', function (row) { return row.status === 'active' && row.training === false; }, 'ready'],
    ['new', 'New this month', function (row) { return row.isNew; }, 'ready'],
    ['birthdays', 'Birthday this month', function (row) { return here(row) && !!row.birthdayOn; }, 'ready'],
    ['card-problem', 'Card problem', function (row) { return !!problem(row); }, 'ready'],
  ];
  function problem(row) { return here(row) && at.cards && at.cards[row.id] || ''; }

  /** "away~Taekwondo~Orange" in the address: the list, the program, the belt. */
  function parts(view) {
    var said = String(view || '').split('~');
    var list = LISTS.filter(function (one) { return one[0] === said[0]; })[0] || LISTS[0];
    // "None" is what a saved address called the students with no program.
    return { list: list, key: list[0], program: said[1] === 'None' ? NO_PROGRAM : said[1] || '', belt: said[2] || '' };
  }
  function address(key, program, belt) { return [key, program, belt].join('~').replace(/~+$/, ''); }
  /** Another list is opened. The Taekwondo choice is active students only, so it is let go with any other list. */
  function listAddress(key, said) { return address(key, said.program === TKD && key ? '' : said.program, said.belt); }

  function letters(text) { return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
  function digits(text) { return String(text || '').replace(/\D/g, ''); }
  /** Every word has to be somewhere in the student or the parent, in any order, or it is the email or the phone. */
  function matches(row) {
    var typed = at.q.trim().toLowerCase();
    if (!typed) return true;
    // Without an @ an email has to start with what is typed: "mail" is in half of all addresses.
    var email = String(row.email || '').toLowerCase().indexOf(typed);
    var number = digits(typed);
    return root.CrmUi.nameFinds([row.firstName, row.lastName, row.parent, row.plan].join(' '), typed) ||
      (typed.length > 2 && (typed.indexOf('@') >= 0 ? email >= 0 : email === 0)) ||
      (number.length > 3 && digits(row.phone).indexOf(number.length === 11 && number[0] === '1' ? number.slice(1) : number) >= 0);
  }
  /* ---- programs ----
   * The program comes from the belt, and from the membership for Fitboxing, which has no belts. A
   * student with neither is "No program yet". Go Ninja has no programs, so its students are in no
   * program of this menu. */
  var NO_PROGRAM = 'No program yet';
  /** In the address. Every active student of an LVLUP school who is not in Fitboxing only. */
  var TKD = 'taekwondo-active';
  var TKD_WORDS = 'Active Taekwondo students';
  function lvlup(row) { return String(row.school || '').indexOf('goninja') !== 0; }
  function programOf(row) { return lvlup(row) ? row.program || NO_PROGRAM : ''; }
  /** A student with a Taekwondo and a Fitboxing membership is a Taekwondo student. On hold and canceled are not in it. */
  function taekwondo(row) { return active(row) && lvlup(row) && row.fitboxingOnly !== true; }
  function inProgram(row, of) { return !of || (of === TKD ? taekwondo(row) : programOf(row) === of); }
  function inBelt(row, of) { return !of || (row.belt || 'None') === of; }
  function known() { return ((at.data && at.data.members) || []).concat((at.gone && at.gone.members) || []); }
  /** The rows of one list, with what is typed and picked. A number beside a list is the length of this. */
  function rowsOf(list, program, belt) { return known().filter(function (row) { return list[2](row) && inProgram(row, program) && inBelt(row, belt) && matches(row); }); }

  /* ---- order ---- */

  function nameOf(row) { return (row.firstName + ' ' + row.lastName).trim() || 'No name'; }
  var COLUMNS = [
    { key: 'name', words: 'Student', by: function (row) { return letters(nameOf(row)); } },
    { key: 'age', words: 'Age', num: true, by: function (row) { return row.age; } },
    { key: 'belt', words: 'Belt', by: function (row) { return row.beltOrder == null ? null : row.beltOrder; } },
    { key: 'plan', words: 'Membership', by: function (row) { return letters(row.plan) || null; } },
    { key: 'parent', words: 'Parent', by: function (row) { return letters(row.parent) || null; } },
    { key: 'last', words: 'Last class', by: function (row) { return row.lastClassOn || null; }, down: true },
    { key: 'month', words: '30 days', title: 'Classes in the last 30 days', num: true, by: function (row) { return row.classes30; }, down: true },
    { key: 'belts', words: 'Since belt', title: 'Classes since the last belt', num: true, by: function (row) { return row.sinceBelt; }, down: true },
    { key: 'since', words: 'Joined', by: function (row) { return row.since || null; }, down: true },
    { key: 'price', words: 'Price', num: true, money: true, by: function (row) { return row.priceCents; }, down: true },
    { key: 'next', words: 'Next payment', money: true, by: function (row) { return nextOn(row) || null; } },
    { key: 'card', words: 'Card', money: true, by: function (row) { return problem(row) ? '0' + problem(row) : row.cardExpires ? '1' + row.cardExpires : null; } },
  ];
  function nextOn(row) { return here(row) && at.next && at.next[row.id] || ''; }
  function columns() { return COLUMNS.filter(function (one) { return !one.money || at.data.seesMoney; }); }
  function sorted(rows) {
    var column = COLUMNS.filter(function (one) { return one.key === (at.sort || 'name'); })[0];
    var turn = at.down ? -1 : 1;
    return rows.map(function (row) { return [column.by(row), letters(nameOf(row)), row]; }).sort(function (a, b) {
      // A row with nothing there comes last, whichever way the column goes: the ones who never came are not the longest away.
      if (a[0] == null || b[0] == null) { if (a[0] != null) return -1; if (b[0] != null) return 1; }
      else if (a[0] !== b[0]) return (a[0] < b[0] ? -1 : 1) * turn;
      return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    }).map(function (one) { return one[2]; });
  }

  /* ---- loading ---- */

  function load(quiet) {
    var ctx = at.ctx;
    // `at` is a new one for another school or another person. An answer for the old one is thrown away.
    var own = at;
    var seq = at.seq += 1;
    var school = at.school;
    at.asked = Date.now();
    at.loading = true;
    ctx.api('/v1/desk/members-list?school=' + encodeURIComponent(school)).then(function (res) {
      if (own !== at || seq !== at.seq) return;
      at.loading = false;
      // This page can be newer than the server for a few minutes. Then Members is the list it was before.
      if (res.status === 404 && !at.data) { root.CrmMembersList.off = true; at.ctx.render(); return; }
      if (res.ok && res.body && Array.isArray(res.body.members)) { at.data = res.body; at.error = ''; askCards(school); }
      else if (!at.data) at.error = res.offline ? 'The CRM did not answer. Members did not load.' : res.status === 401 || res.status === 403 ? 'Sign in was not accepted, so members did not load.' : 'Members did not load.';
      else if (quiet) return;
      draw();
    });
    if (at.gone || parts(at.view).key === 'canceled') loadGone(school);
  }
  /** The ones who left are many, so they are asked for when somebody looks. */
  function loadGone(school) {
    var own = at;
    at.goneAsked = true;
    at.ctx.api('/v1/desk/members-list?view=canceled&school=' + encodeURIComponent(school)).then(function (res) {
      if (own !== at) return;
      at.goneAsked = false;
      if (res.ok && res.body && Array.isArray(res.body.members)) { at.gone = res.body; at.goneError = ''; }
      else if (!at.gone) at.goneError = 'The students who left did not load.';
      draw();
    });
  }
  function askCards(school) {
    if (!at.data.seesMoney) { at.cards = null; return; }
    var own = at;
    at.ctx.api('/v1/desk/members-list?cards=1&school=' + encodeURIComponent(school)).then(function (res) {
      if (own !== at) return;
      var ok = res.ok && res.body && res.body.cardProblems;
      if (ok) at.cards = res.body.cardProblems;
      // What was known a moment ago is better than nothing.
      if (ok && res.body.nextPayments) at.next = res.body.nextPayments;
      at.lateError = !at.next;
      at.cardsError = !at.cards;
      draw();
    });
  }

  /** Under the search box everything is drawn by itself, so a letter typed does not draw the whole page. */
  function draw() {
    var box = root.document && root.document.getElementById('ml-results');
    var fill = function () { box.innerHTML = resultsHtml(); };
    if (box && box.insertAdjacentHTML) { if (root.CrmSteady) root.CrmSteady.around(fill); else fill(); return; }
    if (at.ctx) at.ctx.render();
  }

  /* ---- words ---- */

  function day(on, today) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(on || '')) return '';
    return MONTHS[Number(on.slice(5, 7)) - 1] + ' ' + Number(on.slice(8, 10)) + (on.slice(0, 4) === today.slice(0, 4) ? '' : ', ' + on.slice(0, 4));
  }
  var EVERY = { every_4_weeks: ' / 4 weeks', weekly: ' / week', every_2_weeks: ' / 2 weeks', every_6_months: ' / 6 months', yearly: ' / year' };
  function schoolName(id) { return at.ctx.school(id).name; }
  /** A yearly fee beside a monthly tuition, or a bill at a second school: two prices, never one sum. */
  function alsoPays(row) { return (row.alsoPays || []).map(function (one) { return [at.ctx.money(one.cents) + (EVERY[one.cadence] || ' / month'), one.school ? 'at ' + schoolName(one.school) : '']; }); }
  /** The school has its own line, so the column stays narrow. */
  function atSchool(words) { return words ? '<span class="meta ml-at">' + at.ctx.esc(words) + '</span>' : ''; }
  function cardWords(row) { return row.cardExpires ? row.cardExpires.slice(5) + '/' + row.cardExpires.slice(2, 4) : row.cardType === 'bank' ? 'Bank' : ''; }
  function phone(row) { return row.phone && root.CrmMemberInfo ? root.CrmMemberInfo.address(row.phone) : row.phone || ''; }

  /** What is special about this student now. The list that is open says some of it already. */
  function marks(row, key) {
    var today = at.data.today;
    return [
      row.status === 'hold' && key !== 'on-hold' ? ['On hold', ''] : row.status === 'hold' && row.backOn ? ['Back ' + day(row.backOn, today), ''] : null,
      row.status === 'trial' && key !== 'trial' ? ['Trial', 'new'] : null,
      !here(row) ? [row.status === 'inactive' ? 'Inactive' : row.canceledOn ? 'Left ' + day(row.canceledOn, today) : 'Left', ''] : null,
      here(row) && row.leavingOn ? ['Last day ' + day(row.leavingOn, today), 'warn'] : null,
      row.isNew && key !== 'new' ? ['New', 'new'] : null,
      row.awayDays ? ['Away ' + row.awayDays + ' days', 'warn'] : null,
      here(row) && row.birthdayOn && key === 'birthdays' ? ['Birthday ' + day(today.slice(0, 5) + row.birthdayOn, today), 'glad'] : null,
    ].filter(Boolean);
  }

  function pickButton(id, words) {
    var on = !!at.picked[id];
    return '<button type="button" class="ml-pick" role="checkbox" aria-checked="' + on + '" data-act="ml-pick" data-id="' + at.ctx.esc(id) + '" aria-label="' + at.ctx.esc(words) + '"><span class="box" aria-hidden="true"></span></button>';
  }

  /** Under the name where the columns do not fit. Whose card has a problem comes a moment after the list, so it goes
   * in this line and in the Card column, which are there already: a new mark would make the row grow under a finger. */
  function lineHtml(row) {
    var esc = at.ctx.esc;
    var age = row.age == null ? '' : 'Age ' + row.age;
    var more = [row.belt || row.program, row.parent].filter(Boolean).join(' · ');
    return (problem(row) ? '<b class="ml-bad ml-card">' + esc(problem(row)) + (age ? ' · ' : '') + '</b>' : '') + esc(age) + (more ? '<span class="ml-far">' + (age || problem(row) ? ' · ' : '') + esc(more) + '</span>' : '');
  }

  function cell(row, column, key) {
    var esc = at.ctx.esc;
    var today = at.data.today;
    if (column.key === 'name') {
      return '<button type="button" class="ml-name" data-act="open" data-id="' + esc(row.id) + '">' + esc(nameOf(row)) + '</button>' +
        '<span class="ml-marks">' + marks(row, key).map(function (one) { return '<span class="ml-mark ' + one[1] + '">' + esc(one[0]) + '</span>'; }).join('') + '</span>' +
        '<span class="ml-line meta">' + lineHtml(row) + '</span>' +
        (at.school === 'all' ? '<span class="meta ml-school">' + esc(at.ctx.school(row.school).name) + '</span>' : '');
    }
    if (column.key === 'age') return row.age == null ? '' : String(row.age);
    if (column.key === 'belt') return esc(row.belt);
    if (column.key === 'plan') return esc(row.plan) || '<span class="meta">None</span>';
    if (column.key === 'parent') return '<span class="ml-parent">' + esc(row.parent) + '</span><span class="meta">' + esc(phone(row)) + '</span><span class="meta ml-email">' + esc(row.email) + '</span>';
    if (column.key === 'last') return row.lastClassOn ? esc(day(row.lastClassOn, today)) : '<span class="meta">Never</span>';
    if (column.key === 'month') return String(row.classes30);
    if (column.key === 'belts') return row.sinceBelt == null ? '' : String(row.sinceBelt);
    if (column.key === 'since') return esc(day(row.since, today));
    if (column.key === 'price') return row.priceCents == null ? '' : esc(at.ctx.money(row.priceCents)) + (EVERY[row.cadence] ? '<span class="meta">' + esc(EVERY[row.cadence].slice(3)) + '</span>' : '') + atSchool(row.priceSchool ? 'at ' + schoolName(row.priceSchool) : '') + alsoPays(row).map(function (one) { return '<span class="meta">+ ' + esc(one[0]) + '</span>' + atSchool(one[1]); }).join('');
    if (column.key === 'next') return at.next || !here(row) ? esc(day(nextOn(row), today)) : '<span class="meta">' + (at.lateError ? 'Not loaded' : '…') + '</span>';
    return problem(row) ? '<b class="ml-bad"' + (cardWords(row) ? ' title="' + esc(problem(row) + ', ' + cardWords(row)) + '"' : '') + '>' + esc(problem(row).replace(/^Card (\w)/, function (all, first) { return first.toUpperCase(); })) + '</b>' : esc(cardWords(row));
  }

  function rowsHtml(rows, key) {
    var list = columns();
    return rows.map(function (row) {
      return '<tr data-act="open" data-id="' + at.ctx.esc(row.id) + '" data-steady="ml|' + at.ctx.esc(row.id) + '"><td class="ml-c-pick">' + pickButton(row.id, 'Choose ' + nameOf(row)) + '</td>' + list.map(function (column) {
        return '<td class="ml-c-' + column.key + (column.num ? ' num' : '') + '">' + cell(row, column, key) + '</td>';
      }).join('') + '</tr>';
    }).join('');
  }

  /* ---- the page ---- */

  function chosen() { return known().filter(function (row) { return at.picked[row.id]; }); }
  function listRows() { var said = parts(at.view); return sorted(rowsOf(said.list, said.program, said.belt)); }

  function pickList(id, words, rows, value, of, first) {
    var esc = at.ctx.esc;
    var found = {};
    var program = id === 'ml-program';
    rows.forEach(function (row) {
      var name = program ? of(row) : of(row) || 'None';
      if (!name) return;
      found[name] = found[name] || { n: 0, order: row.beltOrder }; found[name].n += 1;
    });
    if (first) return programList(id, words, found, value, first);
    if (value && !found[value]) found[value] = { n: 0, order: null };
    var names = Object.keys(found).sort(function (a, b) {
      if (id === 'ml-belt' && found[a].order !== found[b].order) return (found[a].order == null ? 9999 : found[a].order) - (found[b].order == null ? 9999 : found[b].order);
      return a.localeCompare(b);
    });
    if (names.length < 2 && !value) return '';
    return '<select id="' + id + '" aria-label="' + esc(words) + '" data-act="ml-narrow"><option value="">' + esc(words) + '</option>' + names.map(function (name) {
      return '<option value="' + esc(name) + '"' + (name === value ? ' selected' : '') + '>' + esc(name) + ' (' + found[name].n + ')</option>';
    }).join('') + '</select>';
  }

  /** The programs, with the Taekwondo students as the first choice. `first` is how many of them there are. */
  function programList(id, words, found, value, first) {
    var esc = at.ctx.esc;
    if (value && value !== TKD && !found[value]) found[value] = { n: 0 };
    var names = Object.keys(found).sort(function (a, b) { return (a === NO_PROGRAM) - (b === NO_PROGRAM) || a.localeCompare(b); });
    var all = first.n > 0 || value === TKD;
    if (names.length < 2 && !value && !all) return '';
    return '<select id="' + id + '" aria-label="' + esc(words) + '" data-act="ml-narrow"><option value="">' + esc(words) + '</option>' +
      (all ? '<option value="' + TKD + '"' + (value === TKD ? ' selected' : '') + '>' + esc(TKD_WORDS) + ' (' + first.n + ')</option>' : '') +
      names.map(function (name) { return '<option value="' + esc(name) + '"' + (name === value ? ' selected' : '') + '>' + esc(name) + ' (' + found[name].n + ')</option>'; }).join('') + '</select>';
  }
  /** How many the Taekwondo choice holds: the active ones, whichever list is open, with what is typed and the belt that is picked. */
  function taekwondoCount(belt) { return rowsOf(LISTS[0], TKD, belt).length; }

  function listCount(list, said) {
    // Nobody has asked for the ones who left yet. The server says how many there are, while nothing is typed or picked.
    if (list[0] === 'canceled' && !at.gone) return at.q.trim() || said.program || said.belt ? '' : at.data.canceled;
    // Its button is there from the start, so the rows do not move down when the answer comes.
    if (list[0] === 'card-problem' && !at.cards && at.data.seesMoney) return '';
    return rowsOf(list, said.program, said.belt).length;
  }

  function wide() { return !!at.wide && at.wide === at.q.trim(); }
  /** Under the list: who else has this name. The list is one school's rows of one kind, and the server knows everybody. */
  function alsoHtml(rows) {
    var ctx = at.ctx;
    var esc = ctx.esc;
    if (!ctx.search || at.q.trim().length < 2) return '';
    var asked = ctx.search(at.q, wide(), draw);
    if (asked.state === 'loading') return '<p class="quiet ml-also" role="status">Looking for more students…</p>';
    if (asked.state === 'error') return '<div class="note ml-also" role="alert"><p>The search did not load, so some students may be missing.</p><button type="button" class="big" data-act="ml-look">Try again</button></div>';
    var shown = {};
    rows.forEach(function (row) { shown[row.id] = true; });
    var found = asked.hits.filter(function (hit) { return hit.kind !== 'lead' && !shown[hit.id]; });
    var words = { active: 'Active', trial: 'Trial', hold: 'On hold', cancelled: 'Canceled', inactive: 'Inactive' };
    return '<div class="ml-also">' + (found.length ? '<h3>Also found</h3>' + found.map(function (hit) {
      return '<button type="button" class="ml-found" data-act="open" data-id="' + esc(hit.id) + '"><strong>' + esc(hit.name || 'Student') + '</strong> <span class="ml-mark">' + esc(words[hit.status] || hit.status) + '</span>' +
        '<span class="meta">' + esc([schoolName(hit.locationId), hit.parent ? 'Parent ' + hit.parent : ''].filter(Boolean).join(' · ')) + '</span></button>';
    }).join('') : '') +
      (asked.more ? '<p class="quiet">More students match. Type more of the name.</p>' : '') +
      (!rows.length && !found.length && at.school !== 'all' && !wide() && ctx.manySchools ? '<button type="button" class="big" data-act="ml-wide">Search all schools</button>' : '') + '</div>';
  }

  function resultsHtml() {
    var ctx = at.ctx;
    var esc = ctx.esc;
    if (!at.data) {
      return at.error ? '<div class="note" role="alert"><p>' + esc(at.error) + '</p><button type="button" class="big" data-act="ml-again">Try again</button></div>'
        : '<p class="quiet" role="status">Loading members…</p>';
    }
    var said = parts(at.view);
    var lists = LISTS.map(function (list) { return { list: list, n: listCount(list, said) }; }).filter(function (one) {
      // An empty list is not worth a button, except the first one and the one that is open.
      return one.list[0] === '' || one.list[0] === said.key || one.n > 0 || one.n === '';
    });
    var chip = function (one) {
      var on = one.list[0] === said.key;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-act="ml-list" data-view="' + one.list[0] + '" aria-pressed="' + on + '">' + esc(one.list[1]) + (one.n === '' ? '' : ' <span class="ml-n">' + one.n + '</span>') + '</button>';
    };
    var option = function (one) { return '<option value="' + one.list[0] + '"' + (one.list[0] === said.key ? ' selected' : '') + '>' + esc(one.list[1]) + (one.n === '' ? '' : ' (' + one.n + ')') + '</option>'; };
    var ready = lists.filter(function (one) { return one.list[3]; });
    var rows = listRows();
    var all = rowsOf(said.list, '', '');
    var narrow = pickList('ml-program', 'Every program', all.filter(function (row) { return inBelt(row, said.belt); }), said.program, programOf, { n: taekwondoCount(said.belt) }) +
      pickList('ml-belt', 'Every belt', all.filter(function (row) { return inProgram(row, said.program); }), said.belt, function (row) { return row.belt; });
    var headTop = '<div class="ml-lists"><div class="chips">' + lists.filter(function (one) { return !one.list[3]; }).map(chip).join('') + '</div>' +
      (ready.length ? '<div class="chips ml-ready"><span class="meta">Ready lists</span>' + ready.map(chip).join('') + '</div>' : '') + '</div>';
    var head = headTop + '<div class="ml-picks"><select id="ml-show" class="ml-small" aria-label="Which students" data-act="ml-show">' + lists.map(option).join('') + '</select>' + narrow +
      '<select id="ml-sort" class="ml-small" aria-label="Order" data-act="ml-order">' + columns().map(function (column) {
        return '<option value="' + column.key + '"' + ((at.sort || 'name') === column.key ? ' selected' : '') + '>By ' + esc(column.key === 'name' ? 'name' : (column.title || column.words).toLowerCase()) + '</option>';
      }).join('') + '</select></div>';
    if (said.key === 'canceled' && !at.gone) {
      if (!at.goneAsked && !at.goneError) loadGone(at.school);
      return head + (at.goneError ? '<div class="note" role="alert"><p>' + esc(at.goneError) + '</p><button type="button" class="big" data-act="ml-again">Try again</button></div>' : '<p class="quiet" role="status">Loading…</p>');
    }
    if (said.key === 'card-problem' && !at.cards && at.data.seesMoney) {
      return head + (at.cardsError ? '<div class="note" role="alert"><p>The cards did not load.</p><button type="button" class="big" data-act="ml-again">Try again</button></div>' : '<p class="quiet" role="status">Loading…</p>');
    }
    var also = alsoHtml(rows);
    if (!rows.length) {
      var elsewhere = at.q.trim() ? LISTS.slice(0, 5).filter(function (list) { return list[0] !== said.key && rowsOf(list, '', '').length; }) : [];
      return head + '<p class="empty-state"><strong>' + (at.q.trim() ? 'Nobody in ' + esc(said.list[1]) + ' matches.' : 'Nobody is in this list.') + '</strong> ' +
        elsewhere.map(function (list) { return '<button type="button" class="textbtn" data-act="ml-list" data-view="' + list[0] + '">' + esc(list[1]) + ' has ' + rowsOf(list, '', '').length + '</button>'; }).join(' ') +
        (at.q.trim() && !elsewhere.length && !/ml-found|role="status"/.test(also) ? 'Check the spelling, or try the parent’s name.' : '') + '</p>' + also;
    }
    var every = rows.every(function (row) { return at.picked[row.id]; });
    var n = chosen().length;
    // On a phone one number fits beside the name: the one the list is sorted by, or the last class.
    var by = ['plan', 'month', 'belts', 'since', 'price', 'next', 'card'].indexOf(at.sort) >= 0 ? at.sort : 'last';
    var what = columns().filter(function (column) { return column.key === by; })[0];
    var table = '<table data-by="' + by + '" class="ml-table' + (ctx.beside ? ' beside' : '') + '"><thead><tr><th class="ml-c-pick"></th>' + columns().map(function (column) {
      var on = (at.sort || 'name') === column.key;
      return '<th scope="col" class="ml-c-' + column.key + (column.num ? ' num' : '') + '"' + (on ? ' aria-sort="' + (at.down ? 'descending' : 'ascending') + '"' : '') + '><button type="button" data-act="ml-sort" data-key="' + column.key + '"' + (column.title ? ' title="' + esc(column.title) + '"' : '') + '>' + esc(column.words) + '<span class="ml-arrow" aria-hidden="true">' + (on ? (at.down ? '↓' : '↑') : '') + '</span></button></th>';
    }).join('') + '</tr></thead><tbody id="ml-rows">' + rowsHtml(rows.slice(0, at.shown), said.key) + '</tbody></table>';
    return headTop + '<div class="ml-tools">' + head.slice(headTop.length) + '<div class="ml-act"><button type="button" class="ml-pick ml-all" role="checkbox" aria-checked="' + (every ? 'true' : n ? 'mixed' : 'false') + '" data-act="ml-all"><span class="box" aria-hidden="true"></span><span>All ' + rows.length + ' shown</span></button>' +
      (n ? '' : actionsHtml(0)) + (what ? '<span class="meta ml-what">' + esc(what.words) + '</span>' : '') + '</div></div>' + table +
      (rows.length > at.shown ? '<button type="button" class="big ml-more" id="ml-more" data-act="ml-more">Show more</button>' : '') + also +
      (n ? '<div class="ml-bar" role="group" aria-label="With the ones you chose"><strong>' + n + ' chosen</strong>' + actionsHtml(n) + '<button type="button" class="textbtn" data-act="ml-clear">Clear</button></div>' : '');
  }

  function actionsHtml(n) {
    return (n && at.ctx.compose ? '<button type="button" class="chip" data-act="ml-write" data-channel="sms">Text</button><button type="button" class="chip" data-act="ml-write" data-channel="email">Email</button>' : '') +
      (!n && at.ctx.compose ? '<span class="meta ml-hint">Tick students to text or email them.</span>' : '') +
      (at.data.canDownload ? '<button type="button" class="chip" data-act="ml-download">Download</button>' : '');
  }

  function html(ctx) {
    var school = ctx.scope || 'all';
    if (at.school !== school) { at = fresh(); at.school = school; }
    at.ctx = ctx;
    if (at.view !== ctx.view) { at.view = ctx.view || ''; at.shown = STEP; at.picked = {}; }
    if (ctx.ready !== false && !at.loading && !(at.error && !at.data) && Date.now() - at.asked > FRESH) load(true);
    return '<div class="ml"><div class="ml-search"><input id="ml-q" type="search" autocomplete="off" aria-label="Search members" placeholder="Name, parent, phone or email" data-caret="members" value="' + ctx.esc(at.q) + '"></div><div id="ml-results">' + resultsHtml() + '</div></div>';
  }

  /* ---- a file ---- */

  /** A cell that starts like a formula is written as words, so a spreadsheet never runs what a family typed. */
  function csvCell(value) {
    var said = String(value == null ? '' : value);
    if (/^[=+\-@\t\r]/.test(said)) said = "'" + said;
    return /[",\n\r]/.test(said) ? '"' + said.replace(/"/g, '""') + '"' : said;
  }
  function csv(rows) {
    var status = { active: 'Active', trial: 'Trial', hold: 'On hold', cancelled: 'Canceled', inactive: 'Inactive' };
    var money = at.data.seesMoney;
    var lines = [['First name', 'Last name', 'School', 'Status', 'Age', 'Program', 'Belt', 'Membership', 'Parent', 'Phone', 'Email', 'Joined', 'Last class', 'Classes in the last 30 days', 'Classes since the last belt', 'Last day']
      .concat(money ? ['Price', 'Billed', 'Also pays', 'Next payment', 'Card expires', 'Card problem'] : [])];
    rows.forEach(function (row) {
      lines.push([row.firstName, row.lastName, at.ctx.school(row.school).name, status[row.status] || row.status, row.age, row.program, row.belt, row.plan, row.parent, phone(row), row.email, row.since, row.lastClassOn, row.classes30, row.sinceBelt, row.leavingOn || row.canceledOn]
        .concat(money ? [row.priceCents == null ? '' : (row.priceCents / 100).toFixed(2), row.priceCents == null ? '' : (EVERY[row.cadence] || ' / month').slice(3) + (row.priceSchool ? ' at ' + schoolName(row.priceSchool) : ''), alsoPays(row).map(function (one) { return one.join(' ').trim(); }).join(', '), at.next || !here(row) ? nextOn(row) : 'Not loaded', row.cardExpires, problem(row)] : []));
    });
    return '\ufeff' + lines.map(function (line) { return line.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }
  function download() {
    var rows = chosen();
    rows = sorted(rows.length ? rows : listRows());
    var link = root.document.createElement('a');
    link.href = root.URL.createObjectURL(new root.Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }));
    link.download = 'members-' + at.school + '-' + (parts(at.view).key || 'active') + '-' + at.data.today + '.csv';
    link.click();
    setTimeout(function () { root.URL.revokeObjectURL(link.href); }, 1000);
    at.ctx.toast('ok', 'The file has ' + rows.length + (rows.length === 1 ? ' student.' : ' students.') + ' It has families’ phone numbers and emails in it, so keep it safe.');
  }

  /* ---- taps ---- */

  function handle(act, el, ctx) {
    act = String(act || '');
    if (act.indexOf('ml-') !== 0) return false;
    at.ctx = ctx;
    var said = parts(at.view);
    if (act === 'ml-list') ctx.setView(listAddress(el.getAttribute('data-view'), said));
    else if (act === 'ml-again') { at.error = ''; at.goneError = ''; at.cardsError = false; load(); draw(); }
    else if (act === 'ml-wide') { at.wide = at.q.trim(); draw(); }
    else if (act === 'ml-look') { ctx.searchAgain(); draw(); }
    else if (act === 'ml-more') more();
    else if (act === 'ml-pick') { var id = el.getAttribute('data-id'); if (at.picked[id]) delete at.picked[id]; else at.picked[id] = true; draw(); }
    else if (act === 'ml-all') { var rows = listRows(); var every = rows.every(function (row) { return at.picked[row.id]; }); rows.forEach(function (row) { if (every) delete at.picked[row.id]; else at.picked[row.id] = true; }); draw(); }
    else if (act === 'ml-clear') { at.picked = {}; draw(); }
    else if (act === 'ml-sort') order(el.getAttribute('data-key'), true);
    else if (act === 'ml-write' && ctx.compose) {
      ctx.compose({ channel: el.getAttribute('data-channel'), replace: true, recipients: sorted(chosen()).map(function (row) { return { memberId: row.id, name: nameOf(row) }; }) });
    } else if (act === 'ml-download' && at.data.canDownload) download();
    return true;
  }

  function order(key, turn) {
    var column = COLUMNS.filter(function (one) { return one.key === key; })[0];
    if (!column) return;
    if (turn && (at.sort || 'name') === key) at.down = !at.down;
    else at.down = !!column.down;
    at.sort = key;
    at.shown = STEP;
    draw();
  }

  /** The next rows go under the ones that are there. Nothing above them is drawn again. */
  function more() {
    var said = parts(at.view);
    var rows = listRows();
    var from = at.shown;
    at.shown += STEP;
    var body = root.document && root.document.getElementById('ml-rows');
    if (!body || !body.insertAdjacentHTML) { if (at.ctx) at.ctx.render(); return; }
    body.insertAdjacentHTML('beforeend', rowsHtml(rows.slice(from, at.shown), said.key));
    var button = root.document.getElementById('ml-more');
    if (button && rows.length <= at.shown) button.remove();
  }

  function onInput(target, ctx) {
    var id = target && target.id;
    if (id === 'ml-q') {
      at.ctx = ctx;
      at.q = target.value;
      at.shown = STEP;
      draw();
      return true;
    }
    if (['ml-program', 'ml-belt', 'ml-show', 'ml-sort'].indexOf(id) < 0) return false;
    var said = parts(at.view);
    if (id === 'ml-sort') order(target.value, false);
    else ctx.setView(id === 'ml-show' ? listAddress(target.value, said) : id === 'ml-program' ? address(target.value === TKD ? '' : said.key, target.value, said.belt) : address(said.key, said.program, target.value));
    return true;
  }

  if (root.document && root.document.addEventListener) root.document.addEventListener('scroll', function () {
    if (at.box) return;
    at.box = true;
    root.requestAnimationFrame(function () {
      at.box = false;
      var button = root.document.getElementById('ml-more');
      if (button && button.getBoundingClientRect && button.getBoundingClientRect().top < root.innerHeight * 2.5) more();
    });
  }, { capture: true, passive: true });

  root.CrmMembersList = { html: html, handle: handle, onInput: onInput, csvCell: csvCell, csv: csv, off: false,
    /** A new sign-in may load what was refused before. A list that is here stays. */
    clearLoadError: function () { if (!at.data) at = fresh(); },
    reset: function () { at = fresh(); } };
})(typeof window !== 'undefined' ? window : globalThis);
