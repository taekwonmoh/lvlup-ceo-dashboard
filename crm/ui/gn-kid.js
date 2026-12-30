/* One child on the Go Ninja side: allergy and pickup words, check in, picked up by whom, undo,
 * and the form for the facts. After School, camps and Parent Night Out all use it.
 * A missing fact always says "Nothing on file". */
(function (root) {
  var NOTHING = 'Nothing on file';
  var UNSURE = 'We could not reach the CRM. We do not know if this was saved.';
  var OLD = 'This list is from before. The CRM did not answer just now.';
  var DAYS = [['mon', 'Mon', 'Monday'], ['tue', 'Tue', 'Tuesday'], ['wed', 'Wed', 'Wednesday'], ['thu', 'Thu', 'Thursday'], ['fri', 'Fri', 'Friday']];
  var MOST = 10; // names on one list

  var cache = {};
  var busy = {};    // a visit that is being saved
  var wrong = {};   // what the server said about it
  var rows = {};    // what a tap needs: the child and what to do after
  var sheet = null; // who is picking up
  var form = null;  // the facts form
  var pair = null;  // two entries with one name: is it one child?
  var opener = '';  // where the cursor goes back to
  var lastBox = ''; // the box of a form the cursor was in last
  var saves = 0;    // goes up when a save starts and when it ends. A list asked before that is old
  var sought = '';  // the child Find was asked for
  var held = {};    // the order of a list while somebody works on it
  var pressed = {}; // when a child's button was last pressed
  var quiet = 0;    // rows may just have moved, so a finger on its way down is not a press

  /* ---- shared with the other Go Ninja pages ---- */
  function said(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function codeOf(res) { return (res && res.body && res.body.error && res.body.error.code) || ''; }
  /** Nothing came back, or the server fell over. Either way, what happened is not known. */
  function silent(res) { return !res || !res.status || res.status >= 500; }
  function dayText(date, how) { return date ? new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, how || { month: 'short', day: 'numeric' })) : ''; }
  function clock(time) { var part = String(time || '').split(':'); var hour = Number(part[0]); return part[1] ? (hour % 12 || 12) + ':' + part[1] + (hour < 12 ? ' AM' : ' PM') : ''; }
  function clockOf(iso) { var at = new Date(iso); return isNaN(at) ? '' : at.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' '); }
  function dayOf(iso) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }
  function newKey() {
    var bytes = root.crypto.getRandomValues(new Uint8Array(18));
    return Array.prototype.map.call(bytes, function (byte) { return ('0' + byte.toString(16)).slice(-2); }).join('');
  }
  function fullName(kid) { return [kid.first, kid.last].filter(Boolean).join(' ') || 'Child'; }
  function titled(kid) { return fullName(kid) + (kid.age != null && kid.age !== '' ? ', ' + kid.age : ''); }

  /** Reads once, keeps the answer a minute, and leaves the old one on screen while it reads again. */
  function ask(ctx, key, path, list) {
    var had = cache[key];
    if (had) had.used = Date.now();
    if (had && (had.busy || had.state === 'error' || Date.now() - had.at < 60000)) return had;
    var row = { at: Date.now(), used: Date.now(), path: path, list: list, busy: true, state: had && had.body ? 'ready' : 'loading', body: had ? had.body : null, message: had && had.body ? had.message : '', read: had ? had.read : 0 };
    var from = saves;
    cache[key] = row;
    ctx.api(path).then(function (res) {
      if (cache[key] !== row) return;
      row.busy = false;
      // Something was saved while this was on its way. It may be from before that, so ask once more.
      if (row.body && from !== saves) { row.at = 0; ctx.render(); return; }
      row.at = Date.now();
      if (res && res.ok && res.body && (!list || Array.isArray(res.body[list]))) { row.state = 'ready'; row.read = row.at; row.body = res.body; row.body.may = row.body.may || {}; row.message = ''; }
      else if (row.body && silent(res)) row.message = OLD;
      else { row.state = 'error'; row.body = null; row.message = silent(res) ? 'The CRM did not answer. Check the internet.' : said(res, 'This list did not load.'); }
      ctx.render();
    });
    return row;
  }
  function forget(start) { Object.keys(cache).forEach(function (key) { if (key.indexOf(start) === 0) delete cache[key]; }); }
  /** Read again at the next draw, with the old list on screen until then. */
  function stale(start) { Object.keys(cache).forEach(function (key) { if (key.indexOf(start) === 0 && !cache[key].busy) { cache[key].at = 0; if (cache[key].state === 'error') delete cache[key]; } }); }

  /** The lists on the screen are read again by themselves, so a second iPad sees who was checked in.
   *  The page is only drawn again when something is different. `soon`: the page just came back to the front. */
  function refresh(ctx, soon) {
    var keys = Object.keys(cache);
    var last = Math.max.apply(null, [0].concat(keys.map(function (key) { return cache[key].used || 0; })));
    keys.forEach(function (key) {
      var row = cache[key];
      if (row.busy || row.asking || !row.path || last - row.used > 1000 || Date.now() - row.at < (soon ? 3000 : 20000)) return;
      if (row.state === 'error') { delete cache[key]; quiet = Date.now(); ctx.render(); return; }
      again(ctx, key).then(function (said) { if (said.changed) { quiet = Date.now(); ctx.render(); } });
    });
  }
  /** Reads one kept list again, whatever its age. An answer from before a save is thrown away. */
  function again(ctx, key) {
    var row = cache[key];
    var from = saves;
    var out = { ok: false, changed: false };
    if (!row || !row.path) return Promise.resolve(out);
    row.asking = true;
    return ctx.api(row.path).then(function (res) {
      row.asking = false;
      if (cache[key] !== row || row.busy || from !== saves) return out;
      out.ok = !!(res && res.ok && res.body && (!row.list || Array.isArray(res.body[row.list])));
      if (!out.ok && !silent(res)) return out;
      var words = out.ok ? '' : OLD;
      if (out.ok) { res.body.may = res.body.may || {}; row.at = row.read = Date.now(); }
      out.changed = words !== row.message || (out.ok && JSON.stringify(res.body) !== JSON.stringify(row.body));
      row.message = words;
      if (out.ok) row.body = res.body;
      return out;
    });
  }
  /** Everything that saves goes through here. */
  function send(ctx, path, options) {
    saves += 1;
    return ctx.api(path, options).then(function (res) { saves += 1; return res; });
  }

  /** Children stay where they are while somebody works on the list, also when they no longer fit it: the
   *  button under a finger is never suddenly the next child's. `want` is who belongs here now, in order.
   *  A new `stamp` (another filter, another day) or two minutes without a press puts them in order again. */
  function steady(name, stamp, want, all, idOf) {
    var had = held[name];
    if (!had || had.stamp !== stamp || Date.now() - had.at > 120000) {
      if (had && had.stamp === stamp) quiet = Date.now();
      had = held[name] = { stamp: stamp, at: Date.now(), ids: [] };
    }
    want.forEach(function (one) { if (had.ids.indexOf(idOf(one)) < 0) had.ids.push(idOf(one)); });
    return had.ids.map(function (id) { return all.filter(function (one) { return idOf(one) === id; })[0]; }).filter(Boolean);
  }
  /** Another page: the next list starts in its own order. */
  function fresh() { held = {}; sought = ''; }
  /** Find opened a list for one child: the page goes to that child's name. */
  function seek(ctx, id) { sought = id || ''; if (sought) ctx.side.focusOn('gn-found', 'show'); }
  function foundId(kid) { return sought && (kid.kidId === sought || kid.memberId === sought) ? ' id="gn-found" tabindex="-1"' : ''; }
  /** A second tap of a double tap, or a tap while the rows were moving, does nothing. */
  function early(key) {
    var now = Date.now();
    var soon = now - (pressed[key] || 0) < 700 || now - quiet < 500;
    if (!soon) { pressed[key] = now; Object.keys(held).forEach(function (name) { held[name].at = now; }); }
    return soon;
  }

  /** What is kept under this key, without asking. */
  function kept(key) { return cache[key] ? cache[key].body : null; }
  /** Every answer that is kept under this name. */
  function each(start, fn) { Object.keys(cache).forEach(function (key) { if (key.indexOf(start) === 0 && cache[key].body) fn(cache[key].body, key); }); }

  /** An error with a way to try again. `act` belongs to the page. */
  function errorHtml(ctx, message, act) {
    return '<div class="gn-error" role="alert">' + ctx.icon('alert') + '<div><strong>This did not load</strong><p>' + ctx.esc(message) + '</p><button type="button" class="big" data-act="' + act + '">Try again</button></div></div>';
  }
  function button(ctx, act, label, attrs, cls) {
    return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + Object.keys(attrs || {}).map(function (at) {
      return attrs[at] === true ? ' ' + at : attrs[at] === false || attrs[at] == null ? '' : ' ' + at + '="' + ctx.esc(attrs[at]) + '"';
    }).join('') + '>' + label + '</button>';
  }
  /** A sheet over the page. `close` is the act that closes it. */
  function sheetHtml(ctx, title, body, close, wide) {
    return '<div class="sheet gn-sheet' + (wide ? ' wide' : '') + '"><button type="button" class="sheet-back" data-act="' + close + '" tabindex="-1" aria-label="Close"></button>' +
      '<div class="panel" role="dialog" aria-modal="true" aria-labelledby="gk-title"><div class="gn-sheet-head"><h2 id="gk-title" tabindex="-1">' + title + '</h2><button type="button" class="gn-x" data-act="' + close + '" aria-label="Close">' + ctx.icon('x') + '</button></div>' + body + '</div></div>';
  }

  /* ---- words ---- */
  /** `cell` is for a table column that already says what it is. */
  function allergyHtml(ctx, kid, cell) {
    var more = alsoSaid(kid).allergies;
    return ownAllergyHtml(ctx, kid, cell) + (more.length ? '<span class="gn-allergy">' + ctx.icon('alert') + '<span>' + ctx.esc(otherName(kid, 'allergies')) + ' has: ' + ctx.esc(more.join('. ')) + '. Ask if it is the same child.</span></span>' : '');
  }
  /** How the other entry is called here. Most have the same name. GymDesk may have a new first name for a child, or a middle name. */
  function otherName(kid, what) {
    var names = (kid.twins || []).filter(function (twin) { return !what || (twin[what] || []).length; }).map(fullName);
    var low = fullName(kid).toLowerCase();
    var other = names.filter(function (name, at) { return name.toLowerCase() !== low && names.indexOf(name) === at; });
    return other.length ? other.join(' and ') + ', maybe the same child,' : 'Another ' + fullName(kid) + ' on file';
  }
  /** "Other note" in the form: an inhaler in the bag, or a second parent. Wherever the child is on a list, always
   *  under the allergies and who may NOT pick up. A long one is shortened, and one tap shows all of it. */
  var SHORT = 160;
  var allOf = {};
  function noteHtml(ctx, kid) {
    if (!kid.note) return '';
    var id = String(kid.kidId || kid.memberId || '');
    var lines = kid.note.split(/\n+/).filter(Boolean);
    var long = kid.note.length > SHORT || lines.length > 2;
    var words = long && !allOf[id] ? lines.slice(0, 2).join('\n').slice(0, SHORT).replace(/\s+\S*$/, '') + ' …' : kid.note;
    return '<span class="gn-note"><strong>Note:</strong> ' + ctx.esc(words).replace(/\n+/g, '<br>') + '</span>' + (long ? button(ctx, 'gk-note', (allOf[id] ? 'Show less' : 'Show all') + '<span class="gn-sr"> of the note about ' + ctx.esc(fullName(kid)) + '</span>', { 'data-id': id, 'aria-expanded': allOf[id] ? 'true' : 'false' }, 'textbtn gn-note-all') : '');
  }
  /**
   * Online the youngest age is the program's: 6 for Summer Camp, 7 for a no-school day or Parent Night Out.
   * Anybody on staff may add a younger child, so this is only said, and stops nothing.
   * `ages` is for a Movement Academy class, which has its own youngest and oldest age: { min, max }.
   * `minAge` is the youngest age of the camp or night. Empty keeps 7, the age of those other programs.
   */
  function youngWords(first, birthDate, age, onDay, ages, minAge) {
    var years = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(birthDate || '')) && birthDate > '1990') years = Number(onDay.slice(0, 4)) - Number(birthDate.slice(0, 4)) - (onDay.slice(5) < birthDate.slice(5) ? 1 : 0);
    else if (age != null && /^\d{1,2}$/.test(String(age).trim())) years = Number(age);
    if (years == null || years < 0) return '';
    if (ages) {
      var inside = (ages.min == null || years >= ages.min) && (ages.max == null || years <= ages.max);
      return inside ? '' : (first || 'This child') + ' is ' + years + '. The website books ' + agesWords(ages) + ' for this class. You can add ' + (first || 'the child') + ' here.';
    }
    var floor = minAge == null ? 7 : minAge;
    return years >= floor ? '' : (first || 'This child') + ' is under ' + floor + '. The website books from age ' + floor + '. You can add ' + (first || 'the child') + ' here.';
  }
  /** "ages 5 to 6", "ages 7 and up", or nothing when a class has no ages yet. */
  function agesWords(ages) {
    if (!ages || (ages.min == null && ages.max == null)) return '';
    if (ages.max == null) return 'ages ' + ages.min + ' and up';
    if (ages.min == null) return 'ages up to ' + ages.max;
    return ages.min === ages.max ? 'age ' + ages.min : 'ages ' + ages.min + ' to ' + ages.max;
  }
  /** What other entries with this child's name say, and this one does not. Each thing once. */
  function alsoSaid(kid) {
    var out = { allergies: [], mayNot: [] };
    var low = function (words) { return String(words || '').toLowerCase().trim(); };
    var add = function (list, words, own) { if (words && list.concat(own).map(low).indexOf(low(words)) < 0) list.push(words); };
    (kid.twins || []).forEach(function (twin) {
      (twin.allergies || []).forEach(function (row) { add(out.allergies, row && row.text || row,  (kid.allergies || []).map(function (row) { return row.text; })); });
      (twin.mayNot || []).forEach(function (who) { add(out.mayNot, who.name, (kid.mayNot || []).map(function (row) { return row.name; })); });
    });
    return out;
  }
  function ownAllergyHtml(ctx, kid, cell) {
    var list = (kid.allergies || []).map(function (row) { return row.text; }).filter(Boolean);
    // "Medical:" is always written out. In a table the column is "Allergies and medical", and these words are not an allergy.
    var medical = kid.medicalNotes ? '<span class="gn-allergy">' + ctx.icon('alert') + '<span>Medical: ' + ctx.esc(kid.medicalNotes) + '</span></span>' : '';
    // Medical notes typed online by somebody who is not confirmed. Staff see them, and they are not on file until a parent was called.
    medical += toldMedical(kid).map(function (words) { return '<span class="gn-told">' + (cell ? '' : ctx.icon('alert')) + '<span><strong>' + (cell ? 'Not confirmed' : 'Typed online, not confirmed:') + '</strong> Medical: ' + ctx.esc(words) + '</span></span>'; }).join('');
    if (list.length) return '<span class="gn-allergy">' + ctx.icon('alert') + '<span>' + (cell ? '<span class="gn-sr">Allergy: </span>' : 'Allergy: ') + ctx.esc(list.join('. ')) + '</span></span>' + medical;
    if (kid.noAllergiesOn) return '<span class="gn-quiet">No allergies. A parent told us on ' + dayText(String(kid.noAllergiesOn).slice(0, 10)) + '.</span>' + medical;
    // Medical notes are not an answer about allergies. The question stays open until a parent answers it.
    return '<span class="gn-missing">' + (cell && !medical ? '' : 'Allergies: ') + NOTHING + '</span>' + medical;
  }
  /** Medical notes that wait for a call, each text once. */
  function toldMedical(kid) { return (kid.told || []).map(function (one) { return one.medical; }).filter(function (words, at, all) { return words && all.indexOf(words) === at; }); }
  function parentContactHtml(ctx, kid) {
    var rows = sureParents(kid).filter(function (who) { return who && (who.name || who.phone || who.email); });
    if (!rows.length) return '<span class="gn-missing">Parent: ' + NOTHING + '</span>';
    return rows.map(function (who) {
      return '<span class="gn-line"><strong>' + ctx.esc(who.name || 'Parent') + '</strong>' + (who.phone ? ' · ' + ctx.esc(who.phone) : '') + (who.email ? ' · ' + ctx.esc(who.email) : '') + '</span>';
    }).join('');
  }
  /** Without anybody who is also on the "may not pick up" list. */
  function people(list, word) { return (list || []).filter(function (row) { return row && row.name && !row.barred; }).map(function (row) { return row.name + (word || row.relation ? ' (' + (word || row.relation) + ')' : ''); }); }
  /** Who may NOT pick up, each name once. Two notes about one person are two rows on file, and both are on the child's page. */
  function notNames(kid) { return (kid.mayNot || []).map(function (row) { return String(row.name || '').trim(); }).filter(function (name, at, all) { return name && all.map(function (one) { return one.toLowerCase(); }).indexOf(name.toLowerCase()) === at; }); }
  /* ---- typed on the website and not confirmed ----
   * Anybody can type a child's name there, so none of it opens the door or bars a parent. Somebody
   * named there as "may NOT pick up" leaves with the child only after staff wrote what they checked. */
  function told(kid) { return kid.told || []; }
  /** The same, typed about another entry that may be this child. */
  function twinNot(kid) { return [].concat.apply([], (kid.twins || []).map(function (twin) { return twin.toldMayNot || []; })); }
  function notWords(list) { return list.map(function (who) { return who.name + (who.note ? ' (“' + who.note + '”)' : ''); }).join(', ') + ' may NOT pick up'; }
  /** A waiver counts for one location. The child as the list of the location `at` shows it. */
  function childAt(kid, at) { return at && kid.waivers ? Object.assign({}, kid, { waiver: Object.assign({ on: null, note: null }, kid.waivers[at], { at: at }) }) : kid; }
  function waiverTold(kid) { var one = told(kid).filter(function (row) { return row.waiver; })[0]; return one ? 'Signed online by ' + one.waiver.signer + ', not a parent on file' : ''; }
  /** `people`: only what matters at the door. */
  function toldWords(one, people) {
    var who = function (list) { return list.map(function (person) { return person.name + (person.relation ? ' (' + person.relation + ')' : ''); }).join(', '); };
    var can = (one.pickup || []).slice();
    if (one.payer) can.unshift(one.payer);
    return [can.length ? who(can) + ' can pick up' : '', (one.tookOff || []).length ? 'Our staff took ' + one.tookOff.join(' and ') + ' off the list earlier' : '', (one.mayNot || []).length ? notWords(one.mayNot) : '', one.emergency ? 'Emergency contact ' + [one.emergency.name, one.emergency.phone].filter(Boolean).join(' ') : '', one.medical && !people ? 'Medical notes: “' + one.medical + '”' : '', one.waiver && !people ? 'Waiver signed by ' + one.waiver.signer + ', not a parent on file' : ''].filter(Boolean).join('. ');
  }
  function twinWords(kid) { return notWords(twinNot(kid)) + '. That was about another ' + fullName(kid) + ' on file. Ask if it is the same child.'; }
  /** In a table column there is only room for who may and who may not. */
  function toldHtml(ctx, kid, cell) {
    return told(kid).map(function (one) {
      var names = function (list) { return list.map(function (person) { return person.name; }).join(', '); };
      var can = (one.payer ? [one.payer] : []).concat(one.pickup || []);
      if (cell) return can.length || (one.mayNot || []).length ? '<span class="gn-told"><span><strong>Not confirmed</strong>' + (can.length ? '<br>' + ctx.esc(names(can)) : '') + (one.mayNot.length ? '<br>May NOT: ' + ctx.esc(one.mayNot.map(function (who) { return who.name + (who.note ? ' (“' + who.note + '”)' : ''); }).join(', ')) : '') + '</span></span>' : '';
      var words = toldWords(one, true);
      return words ? '<span class="gn-told">' + ctx.icon('alert') + '<span><strong>Typed online, not confirmed:</strong> ' + ctx.esc(words) + '.' + (one.own ? ' Another child has this name.' : '') + '</span></span>' : '';
    }).join('') + (twinNot(kid).length ? '<span class="gn-told">' + (cell ? '' : ctx.icon('alert')) + '<span><strong>' + (cell ? 'Not confirmed' : 'Typed online, not confirmed:') + '</strong> ' + ctx.esc(twinWords(kid)) + '</span></span>' : '');
  }
  /** Not the person who only paid online for a child with the name of another one. */
  function sureParents(kid) {
    var only = told(kid).filter(function (one) { return one.own; }).map(function (one) { return one.buyerName.toLowerCase(); });
    return only.length ? (kid.parents || []).filter(function (who) { return only.indexOf(who.name.toLowerCase()) < 0; }) : kid.parents || [];
  }
  /** "Dad" and "Avery's dad" stop nobody at the door. Only what is surely no name: a page never stops one the server takes, like Marc Parent. isFullName in src/gn-words.ts decides the rest. */
  var KIN = /^(step|god|grand|great)*(dad|daddy|father|mom|mommy|mum|mother)s?$|^(step|god|grand|great)+parents?$|^parents$|^grand(ma|pa)s?$|^granny$/;
  var BEFORE_A_NAME = /^((step|half)*(brother|sister|sibling)|step(son|daughter)|daughter|uncle|aunt|auntie|cousin|guardian|boyfriend|girlfriend|husband|wife|partner|ex|step|neighbor|nanny|babysitter|friend|his|their|unknown|bio|biological|birth|non|adoptive|legal|former|current)$/;
  var NOT_A_NAME = /^(of|anyone|anybody|someone|somebody|everyone|everybody|nobody|others|people|family|relatives?|except|besides|unless|without|from|who|not|any|only|custodial|noncustodial)$/;
  var LETTERS = { ø: 'o', ł: 'l', đ: 'd', ð: 'd', ı: 'i', æ: 'ae', œ: 'oe', ß: 'ss', þ: 'th' };
  function halfName(name) {
    var tidy = String(name || '').replace(/\s+/g, ' ').trim();
    var words = tidy.replace(/^([^,]+),\s*([^,]+)$/, '$2 $1').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’‘`.]/g, '').replace(/[øłđðıæœßþ]/g, function (letter) { return LETTERS[letter]; })
      .split(/[^\p{L}\p{N}]+/u).filter(function (word) { return word && !/^(jr|sr|ii|iii|mr|mrs|ms|dr)$/.test(word); });
    while (words.length && (KIN.test(words[0]) || BEFORE_A_NAME.test(words[0]))) words.shift();
    var last = words[words.length - 1] || '';
    return words.length < 2 || last.length < 2 || words.some(function (word) { return NOT_A_NAME.test(word); }) || KIN.test(last) || /['’]s\s/.test(tidy);
  }
  function halfNameWords(name) { return 'Type the first and last name. “' + name + '” cannot stop anybody at the door.'; }

  function pickupHtml(ctx, kid, cell) {
    var parents = people(sureParents(kid), 'parent');
    var others = people(kid.pickup);
    var no = notNames(kid);
    var lead = cell ? '' : 'Pickup: ';
    // A parent is known from the family. Who else may come is a fact of its own, and it can be missing.
    var words = parents.concat(others).join(', ');
    return '<span class="gn-pickup">' + (words ? lead + ctx.esc(words) + (others.length ? '' : '. <span class="gn-missing">Others: ' + NOTHING + '</span>') : '<span class="gn-missing">' + lead + NOTHING + '</span>') + '</span>' +
      (no.length ? '<span class="gn-no">' + ctx.icon('x') + '<span>May NOT pick up: ' + ctx.esc(no.join(', ')) + '</span></span>' : '') +
      (alsoSaid(kid).mayNot.length ? '<span class="gn-no">' + ctx.icon('x') + '<span>' + ctx.esc(otherName(kid, 'mayNot').replace(/,$/, '')) + ': may NOT be picked up by ' + ctx.esc(alsoSaid(kid).mayNot.join(', ')) + '. Ask if it is the same child.</span></span>' : '') + toldHtml(ctx, kid, cell);
  }
  /** Two entries with the same name. Only a person can tell if it is one child. */
  function sameButton(ctx, kid, may, id) {
    if (!may || !may.same || !(kid.twins || []).length) return '';
    twins[idOf(kid)] = kid;
    return button(ctx, 'gk-same', 'Same child?<span class="gn-sr"> ' + ctx.esc(otherName(kid).replace(/,$/, '')) + '</span>', { id: 'gk-same-' + id, 'data-kid': kid.kidId || '', 'data-member': kid.memberId || '' }, 'textbtn');
  }
  function schoolHtml(ctx, kid) {
    return [['Grade', kid.grade], ['School', kid.school], ['Getting here', kid.arrives]].map(function (row) {
      return '<span class="gn-fact"><span>' + row[0] + ':</span> ' + (row[1] ? ctx.esc(row[1]) : '<span class="gn-missing">Not set yet</span>') + '</span>';
    }).join('');
  }
  /** Every After School child comes on every school day, so days are only on file when it is fewer. */
  var EVERY_DAY = 'Monday to Friday';
  function daysHtml(kid) {
    if (!kid.days || !kid.days.length) return '<span class="gn-fact">' + EVERY_DAY + '</span>';
    var words = DAYS.filter(function (day) { return kid.days.indexOf(day[0]) >= 0; }).map(function (day) { return day[2]; });
    return '<span class="gn-days" role="img" aria-label="' + words.join(', ') + '">' + DAYS.map(function (day) { return '<i class="' + (kid.days.indexOf(day[0]) >= 0 ? 'on' : '') + '">' + day[1].charAt(0) + '</i>'; }).join('') + '</span>';
  }

  /* ---- here, picked up, undo ---- */
  function keyOf(how) { return how.program + '-' + (how.spotId || how.memberId); }
  /** how: { program, memberId, spotId, canCheckIn, canPickUp, changed(visit) }. Without canPickUp it is the same as canCheckIn. */
  function visitHtml(ctx, kid, how) {
    var key = keyOf(how);
    var visit = kid.visit;
    var name = ctx.esc(kid.first || 'this child');
    rows[key] = { kid: kid, how: how };
    var bad = wrong[key] ? '<span class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(wrong[key]) + '</span></span>' : '';
    function act(what, label, cls, hidden) { return button(ctx, what, label + (hidden ? '<span class="gn-sr"> ' + hidden + '</span>' : ''), { id: what + '-' + key, 'data-key': key, disabled: !!busy[key] }, cls); }
    var before = ((visit && visit.earlier) || []).map(function (one) { return '<span class="gn-quiet">Before that: here ' + clockOf(one.arrivedAt) + ', picked up ' + clockOf(one.leftAt) + (one.pickedUpBy ? ' by ' + ctx.esc(one.pickedUpBy) : '') + '</span>'; }).join('');
    var open = how.canPickUp == null ? how.canCheckIn : how.canPickUp;
    var html;
    if (!visit) html = how.canCheckIn ? act('gk-here', busy[key] ? 'Saving' : 'Check in', 'gn-in', name) : '';
    else if (!visit.leftAt) {
      html = '<span class="gn-state here">' + ctx.icon('check') + '<span>Here since ' + clockOf(visit.arrivedAt) + '</span></span>' +
        (open ? act('gk-pick', 'Picked up', 'gn-in out', name) + act('gk-undo-here', 'Undo', 'gn-undo', 'the check-in of ' + name) : '');
    } else {
      html = '<span class="gn-state left"><span>Picked up ' + clockOf(visit.leftAt) + (visit.pickedUpBy ? ' by ' + ctx.esc(visit.pickedUpBy) : '') + '</span></span>' +
        (visit.releasedBy ? '<span class="gn-quiet">Saved by ' + ctx.esc(visit.releasedBy) + (visit.idName || (visit.idChecked || []).length ? '. ID looked at' : '') + '</span>' : '') + (visit.checked ? '<span class="gn-quiet">Named online as may NOT pick up. Checked: ' + ctx.esc(visit.checked.what) + ', with ' + ctx.esc(visit.checked.with) + '</span>' : '') + (open ? act('gk-undo-left', 'Undo', 'gn-undo', 'the pickup of ' + name) : '') + (how.canCheckIn ? act('gk-back', 'Came back', 'gn-undo', name + ' is here again') : '');
    }
    return '<div class="gn-visit">' + html + before + bad + '</div>';
  }

  function saveVisit(ctx, key, path, body, done) {
    var row = rows[key];
    if (!row || busy[key]) return;
    busy[key] = true;
    delete wrong[key];
    ctx.render();
    send(ctx, path, { method: 'POST', body: body }).then(function (res) {
      delete busy[key];
      row = rows[key] || row; // the list may have been read again meanwhile
      if (res && res.body && 'visit' in res.body) { row.kid.visit = res.body.visit; if (res.ok && res.body.kidId) row.kid.kidId = res.body.kidId; if (row.how.changed) row.how.changed(res.body.visit); }
      var bad = res && res.ok ? '' : silent(res) ? UNSURE + ' Press the button again. It will not save twice.' : said(res, 'This was not saved. Try again.');
      if (done) done(bad, res);
      else if (bad) wrong[key] = bad;
      // The button that was pressed is gone. A keyboard goes on with the next one for this child.
      var at = root.document && root.document.activeElement;
      if (!done && (!at || !at.id || at === root.document.body)) ctx.side.focusOn((!row.kid.visit ? 'gk-here-' : row.kid.visit.leftAt ? 'gk-undo-left-' : 'gk-pick-') + key, true);
      ctx.render();
    });
  }

  /* ---- who is picking up ---- */
  function openSheet(ctx, key, from) {
    sheet = { key: key, other: false, name: '', yes: false, yesFor: '', saw: false, needId: false, askedId: false, bad: '', stop: false, busy: false, near: [], isNot: [], tried: null, ask: null };
    opener = from || '';
    ctx.side.focusOn('gk-title');
    ctx.render();
  }
  /** While anybody may NOT pick up this child, somebody who is not on file needs a photo ID. The server checks it too. */
  function needsId(kid) { return sheet.needId || guarded(kid); }
  /** A name typed online that nobody answered yet: it can be right, so it asks for the photo ID too. */
  function namedOnline(kid) { return twinNot(kid).length > 0 || told(kid).some(function (one) { return (one.mayNot || []).length > 0; }); }
  function onlyTold(kid) { return !(kid.mayNot || []).length && !alsoSaid(kid).mayNot.length && namedOnline(kid); }
  function guarded(kid) { return (kid.mayNot || []).length > 0 || alsoSaid(kid).mayNot.length > 0 || namedOnline(kid); }
  /** The yes of the parent. While anybody may NOT pick up this child it counts only for the name it was ticked for. */
  function saidYes(kid) { return sheet.yes && (!needsId(kid) || sheet.yesFor === sheet.name); }
  /** Another name in the box is another person. While anybody may NOT pick up this child, both ticks were for the one before. */
  function renamed(ctx, name) {
    if (name === sheet.name) return;
    sheet.name = name;
    if (!needsId(rows[sheet.key].kid)) return;
    var asked = sheet.near.length > 0 || !!sheet.ask;
    sheet.saw = sheet.yes = false;
    // The question was about the name before, so it goes too.
    if (asked) { sheet.near = []; sheet.ask = null; sheet.isNot = []; sheet.bad = ''; sheet.stop = false; ctx.render(); return; }
    ['gk-saw', 'gk-yes'].forEach(function (id) { var box = root.document && root.document.getElementById(id); if (box) box.checked = false; });
  }
  /** `isNot`: names on the "may not" list that staff looked at an ID for. It is another person. `box`: the name was typed, not chosen. */
  function pickedUp(ctx, name, yes, box) {
    var row = rows[sheet.key];
    if (!row || !row.kid.visit) return;
    var mine = sheet;
    if (!mine.tried || mine.tried.name !== name) { mine.isNot = []; mine.ask = null; }
    if (mine.ask && (mine.ask.what.trim().length < 3 || mine.ask.who.trim().length < 2)) {
      mine.bad = 'Write what you checked, and with whom. Nothing was saved.';
      ctx.side.focusOn('gk-bad');
      ctx.render();
      return;
    }
    mine.tried = { name: name, yes: !!yes, box: !!box };
    mine.near = [];
    mine.askedId = false;
    mine.busy = true;
    mine.bad = '';
    saveVisit(ctx, mine.key, '/v1/goninja/visits/' + encodeURIComponent(row.kid.visit.id) + '/left', Object.assign({ name: name, parentSaidYes: !!yes }, box && mine.saw ? { idName: name } : {}, mine.isNot.length ? { isNot: mine.isNot } : {}, mine.ask ? { checked: { what: mine.ask.what.trim(), with: mine.ask.who.trim() } } : {}), function (bad, res) {
      mine.busy = false;
      if (sheet !== mine) { if (bad) wrong[mine.key] = bad; return; }
      if (!bad) { close(ctx); ctx.side.focusOn('gk-undo-left-' + mine.key, true); return; }
      mine.stop = /^(may_not_pick_up|told_may_not)$/.test(codeOf(res));
      // Typed online that this person may NOT. No press alone goes past it: staff write what they checked.
      if (codeOf(res) === 'told_may_not' && !mine.ask) mine.ask = { what: '', who: '' };
      mine.near = (res && res.body && res.body.near) || [];
      // Somebody else already saved it. The new line on the page says who, so the sheet closes.
      if (codeOf(res) === 'already_picked_up' || codeOf(res) === 'changed') { wrong[mine.key] = bad; close(ctx); return; }
      mine.askedId = !!(res && res.body && res.body.needId);
      if (codeOf(res) === 'not_on_list' || mine.askedId) {
        mine.other = true;
        // A name that was pressed goes in the box, but not "Dad": there staff type what the ID says.
        var next = box ? mine.name : res.body.noName ? '' : name;
        if (next !== mine.name) { mine.name = next; mine.saw = mine.yes = false; }
      }
      if (mine.askedId) {
        // Somebody just put a name on that list. The page reads it again, so it says who.
        if (!needsId(row.kid)) ['after|', 'sessions|', 'roster|'].forEach(stale);
        mine.needId = true;
      }
      // That was a name that may not pick up. The next name needs its own look at an ID.
      if (mine.stop && !mine.near.length) mine.saw = false;
      mine.bad = bad;
      ctx.side.focusOn('gk-bad');
    });
  }
  /** As text, like everywhere for staff: a number is never a link here. */
  function phoneText(ctx, phone) { return phone ? '<strong class="gn-phone">' + ctx.esc(phone) + '</strong>' : ''; }
  /** While anybody may NOT pick up: who put this person on file and when, and if a photo ID is needed. */
  function onFileHtml(ctx, kid, who) {
    if (!needsId(kid)) return '';
    var on = who.added && dayOf(who.added.at);
    var when = on ? (who.added.by === 'Online' ? 'Typed online' : 'Put on file' + (who.added.by ? ' by ' + who.added.by : '')) + (on === dayOf(new Date().toISOString()) ? ' today at ' : ' on ' + dayText(on, { month: 'short', day: 'numeric', year: 'numeric' }) + ' at ') + clockOf(who.added.at) : '';
    return (when ? '<span>' + ctx.esc(when) + '</span>' : '') + (who.askId ? '<span class="gn-id">' + ctx.icon('alert') + '<span>' + (who.askId === 'no_name' ? 'No first and last name on file. ' : '') + 'Photo ID needed</span></span>' : '');
  }
  function sheetBody(ctx) {
    var row = rows[sheet.key];
    var kid = row.kid;
    var esc = ctx.esc;
    var no = (kid.mayNot || []).filter(function (who) { return who.name; });
    no = no.concat(alsoSaid(kid).mayNot.map(function (name) { return { name: name, note: 'From another entry on file, ' + (kid.twins || []).filter(function (twin) { return (twin.mayNot || []).some(function (who) { return who.name === name; }); }).map(titled).join(' and ') + '. It may be the same child.' }; }));
    var may = function (who) { return who.name && !who.barred; };
    // Nobody is asked by calling the person it is about.
    var call = sureParents(kid).filter(function (who) { return who.phone && may(who) && !who.toldNot; }).map(function (who) { return 'Call ' + esc(who.name) + ': ' + phoneText(ctx, who.phone); }).join('. ');
    var named = namedOnline(kid);
    var list = sureParents(kid).filter(may).map(function (who) { return { name: who.name, words: 'Parent', phone: who.phone, toldNot: who.toldNot, who: who }; })
      .concat((kid.pickup || []).filter(may).map(function (who) { return { name: who.name, words: who.relation || 'On the pickup list', phone: who.phone, toldNot: who.toldNot, who: who }; }));
    var seen = {};
    list = list.filter(function (who) { var key = who.name.toLowerCase().trim(); if (seen[key]) return false; seen[key] = true; return true; });
    return (no.length ? '<div class="gn-stop" role="note">' + ctx.icon('x') + '<div>' + no.map(function (who) { return '<strong>May NOT pick up: ' + esc(who.name) + '</strong>' + (who.note ? '<span>' + esc(who.note) + '</span>' : ''); }).join('') + '</div></div>' : '') +
      (toldHtml(ctx, kid) ? '<div class="gn-asked">' + toldHtml(ctx, kid) + '<span>' + (named ? 'Ask a manager before a person named here takes ' : 'Call the parent on file before one of these people takes ') + esc(kid.first || 'the child') + '.</span></div>' : '') +
      '<p class="gn-line">' + allergyHtml(ctx, kid) + '</p>' + noteHtml(ctx, kid) +
      (sheet.bad ? '<div class="gn-wrong box' + (sheet.stop ? ' stop' : '') + '" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + esc(sheet.bad) + '</span></div>' : '') +
      (sheet.near.length ? button(ctx, 'gk-not', 'I looked at an ID. ' + esc(sheet.tried.name) + ' is not ' + esc(sheet.near.join(' or ')), { id: 'gk-not', disabled: sheet.busy }, 'big') : '') +
      (list.length ? '<div class="gn-people">' + list.map(function (who, index) {
        return button(ctx, 'gk-by', '<strong>' + esc(who.name) + '</strong><span>' + esc([who.words, who.toldNot ? '' : who.phone].filter(Boolean).join(' · ')) + '</span>' + (who.toldNot ? '<span class="gn-person-not">Named online as may NOT pick up. Ask a manager first.</span>' : '') + onFileHtml(ctx, kid, who.who), { id: 'gk-by-' + index, 'data-name': who.name, disabled: sheet.busy }, 'gn-person' + (who.toldNot ? ' ask' : ''));
      }).join('') + '</div>' : '<p class="gn-missing">' + (no.length ? 'Nobody else is on file for pickup' : 'Pickup: ' + NOTHING) + '. Ask for the name, and call the parent first.</p>') +
      (sheet.ask ? '<div class="gn-other gn-check"><strong>' + esc(sheet.tried.name) + '</strong><label for="gk-check-what">What did you check?<input id="gk-check-what" autocomplete="off" maxlength="200" value="' + esc(sheet.ask.what) + '"></label><label for="gk-check-who">With whom?<input id="gk-check-who" autocomplete="off" maxlength="80" value="' + esc(sheet.ask.who) + '"></label><p class="gn-quiet">Both are saved with this pickup.</p>' +
        (sheet.other || !list.length ? '' : button(ctx, 'gk-check-save', sheet.busy ? 'Saving' : 'I checked. ' + esc(sheet.tried.name) + ' takes ' + esc(kid.first || 'the child'), { id: 'gk-check-save', disabled: sheet.busy }, 'big primary')) + '</div>' : '') +
      (sheet.other || !list.length ? '<div class="gn-other">' + (needsId(kid) && !sheet.askedId ? '<p class="gn-no">' + ctx.icon('x') + '<span>' + (onlyTold(kid) ? 'Somebody typed online that a person' : 'Somebody') + ' may NOT pick up ' + esc(kid.first || 'this child') + '. Look at this person’s photo ID first.</span></p>' : '') +
        '<label for="gk-other">' + (needsId(kid) ? 'First and last name on the photo ID' : 'First and last name of the person who is here') + '<input id="gk-other" data-fresh autocomplete="off" maxlength="120" value="' + esc(sheet.name) + '"></label>' +
        (needsId(kid) ? '<label class="gn-tick"><input type="checkbox" id="gk-saw" data-fresh' + (sheet.saw ? ' checked' : '') + '> I looked at the photo ID. This is the name on it.</label>' : '') +
        '<p class="gn-quiet">' + (needsId(kid) ? '' : 'Look at an ID. ') + (call || (named ? 'No other parent to call is on file. Ask a manager' : 'No parent phone on file')) + '.</p>' +
        '<label class="gn-tick"><input type="checkbox" id="gk-yes"' + (saidYes(kid) ? ' checked' : '') + ' data-fresh> I called the parent. The parent said yes.</label>' +
        button(ctx, 'gk-other-save', sheet.busy ? 'Saving' : 'Picked up', { disabled: sheet.busy }, 'big primary') + '</div>'
        : button(ctx, 'gk-other-open', 'Somebody else', { disabled: sheet.busy }, 'big'));
  }

  /* ---- two entries with one name ---- */
  var twins = {};
  function idOf(kid) { return kid.kidId || kid.memberId || ''; }
  function openPair(ctx, el) {
    var kid = twins[el.getAttribute('data-kid') || el.getAttribute('data-member')];
    if (kid) askPair(ctx, kid, kid.twins[0], el.id);
  }
  /** `done(ok)` runs after the answer is saved. */
  function askPair(ctx, one, other, from, done) {
    pair = { one: one, other: other, busy: false, bad: '', done: done, sure: false };
    opener = from || '';
    ctx.side.focusOn('gk-title');
    ctx.render();
  }
  function pairBody(ctx) {
    var card = function (kid, label) {
      var parent = kid.parentName || people(kid.parents).join(', ');
      var list = (kid.allergies || []).map(function (row) { return row.text || row; });
      return '<div class="gn-who"><p class="gn-line"><strong>' + label + '</strong></p><p class="gn-quiet">' + ctx.esc([titled(kid), parent ? 'Parent: ' + parent : kid.parentElsewhere ? 'A parent is on file at another location, and your login cannot see the name' : 'No parent on file', kid.memberId ? 'Has a student page' : 'Added at Go Ninja'].join(' · ')) + '</p>' +
        (kid.allergies ? '<p class="gn-line">' + ownAllergyHtml(ctx, { allergies: list.map(function (text) { return { text: text }; }), noAllergiesOn: kid.noAllergiesOn }) + '</p>' : '') + (notNames(kid).length ? '<p class="gn-no">' + ctx.icon('x') + '<span>May NOT pick up: ' + ctx.esc(notNames(kid).join(', ')) + '</span></p>' : '') + (saidNot(kid).length ? '<p class="gn-line"><span class="gn-told">' + ctx.icon('alert') + '<span><strong>Typed online, not confirmed:</strong> ' + ctx.esc(notWords(saidNot(kid))) + '</span></span></p>' : '') + '</div>';
    };
    return (pair.bad ? '<div class="gn-wrong box" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(pair.bad) + '</span></div>' : '') +
      '<p>' + (pair.other.renamed ? 'GymDesk has a new name under the number of ' + ctx.esc(fullName(pair.one)) + ' and ' + ctx.esc(fullName(pair.other)) + '. It may be one child with a corrected name, or a brother or sister.' : 'There are two entries with this name.') + ' If it is one child, allergies and pickup must be together.</p>' + card(pair.one, 'This one') + card(pair.other, 'The other one') +
      (pair.sure ? sureHtml(ctx) : answerHtml(ctx));
  }
  /** Only somebody with both locations can put two entries together, and two student pages stay two. */
  function answerHtml(ctx) {
    var can = pair.other.canJoin !== false;
    return '<div class="gn-foot">' + button(ctx, 'gk-same-no', 'No, two children', { disabled: pair.busy }, 'big') + (can ? button(ctx, 'gk-same-yes', pair.busy ? 'Saving' : 'Yes, one child', { disabled: pair.busy }, 'big') : '') + '</div><p class="gn-quiet">' +
      (can ? 'Yes puts everything on file together. It cannot be taken apart again, so ask the parent when you are not sure.'
        : pair.one.memberId && pair.other.memberId ? 'Both have a student page. If it is one child, write the allergy and the pickup names on both pages.'
          : 'The other entry is at a location you cannot open. If it is one child, ask an owner to put them together. Until then the warning stays here.') + '</p>';
  }
  /** Typed online about this entry, and nobody answered yet. */
  function saidNot(kid) { return (kid.toldMayNot || []).concat([].concat.apply([], told(kid).map(function (one) { return one.mayNot || []; }))); }
  /** What only one of the two has. After "No" it stops showing for the other one. */
  function lost() {
    return [['Only the other one has: ', pair.one, pair.other], ['Only this one has: ', pair.other, pair.one]].map(function (way) {
      var own = (way[1].allergies || []).map(function (row) { return { text: row.text || row }; });
      var more = alsoSaid({ allergies: own, mayNot: way[1].mayNot, twins: [way[2]] });
      var had = saidNot(way[1]).map(function (who) { return who.name.toLowerCase(); });
      var list = more.allergies.concat(more.mayNot.map(function (name) { return 'May NOT pick up: ' + name; }), saidNot(way[2]).filter(function (who) { return had.indexOf(who.name.toLowerCase()) < 0; }).map(function (who) { return 'Typed online: ' + who.name + ' may NOT pick up'; }));
      return list.length ? way[0] + list.join('. ') + '.' : '';
    }).filter(Boolean);
  }
  function sureHtml(ctx) {
    return '<div class="gn-foot ask" role="alert"><strong id="gk-sure" tabindex="-1">' + ctx.esc(lost().join(' ')) + ' After “two children” each one shows only its own. Did you ask the parent?</strong>' +
      button(ctx, 'gk-sure-back', 'Go back', { disabled: pair.busy }, 'big primary') + button(ctx, 'gk-same-no', pair.busy ? 'Saving' : 'Yes, they are two children', { disabled: pair.busy }, 'big') + '</div>';
  }
  /** Takes a "two children" back. The warnings show again and the list asks again. */
  function askAgain(ctx, at) {
    var mine = form;
    var other = (mine.kid.apart || [])[at];
    if (!other || mine.busy) return;
    var who = function (kid) { return kid.kidId ? { kidId: kid.kidId } : { memberId: kid.memberId }; };
    mine.busy = true;
    mine.bad = mine.now = '';
    ctx.render();
    send(ctx, '/v1/goninja/kids/same', { method: 'POST', body: { one: who(mine.kid), other: who(other), same: null } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.kid) {
        var fresh = res.body.kid;
        mine.kid = Object.assign({}, mine.kid, { apart: fresh.apart, twins: fresh.twins }, mine.kid.kidId ? {} : { kidId: fresh.kidId, version: fresh.version });
        if (mine.how.changed) mine.how.changed(fresh);
        ['after|', 'sessions|', 'roster|'].forEach(stale);
        ctx.toast('ok', 'The list asks again if it is one child.');
      } else mine.bad = silent(res) ? UNSURE + ' Press the button again.' : said(res, 'This was not saved. Try again.');
      if (form === mine) ctx.side.focusOn(mine.bad ? 'gk-bad' : 'gk-title');
      ctx.render();
    });
  }
  function savePair(ctx, same) {
    var mine = pair;
    if (!mine || mine.busy) return;
    var who = function (kid) { return kid.kidId ? { kidId: kid.kidId } : { memberId: kid.memberId }; };
    mine.busy = true;
    mine.bad = '';
    ctx.render();
    send(ctx, '/v1/goninja/kids/same', { method: 'POST', body: { one: who(mine.one), other: who(mine.other), same: same } }).then(function (res) {
      mine.busy = false;
      if (res && res.ok) {
        twins = {};
        ['after|', 'sessions|', 'roster|'].forEach(stale);
        if (pair === mine) close(ctx);
        if (mine.done) mine.done(same, res.body);
        ctx.toast('ok', same ? 'It is one child now.' : 'Saved. They are two children.');
        ctx.render();
        return;
      }
      mine.bad = silent(res) ? UNSURE + ' Press the button again. It will not save twice.' : said(res, 'This was not saved. Try again.');
      if (pair === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }

  /* ---- the facts form ----
   * how: { memberId, may, days: true for After School, changed(kid) } */
  function openForm(ctx, kid, how, from) {
    var ours = function (list) { return (list || []).filter(function (row) { return row.from !== 'student'; }); };
    var emergency = ours(kid.emergency)[0] || {};
    form = {
      kid: kid, how: how, busy: false, bad: '', now: '', ask: '', full: [], dirty: false, leave: false,
      values: {
        allergies: ours(kid.allergies).map(function (row) { return row.text; }).join('. '), noAllergies: false, medicalNotes: kid.medicalNotes || '', grade: kid.grade || '', school: kid.school || '', arrives: kid.arrives || '', days: (kid.days || []).slice(),
        emergencyName: emergency.name || '', emergencyPhone: emergency.phone || '', waiverOn: (kid.waiver && kid.waiver.on) || '', waiverNote: (kid.waiver && kid.waiver.note) || '', note: kid.note || '',
        first: kid.first || '', last: kid.last || '', birthDate: kid.birthDate || '', age: kid.age == null ? '' : String(kid.age), parentName: ((kid.parents || [])[0] || {}).name || '', parentPhone: ((kid.parents || [])[0] || {}).phone || '', parentEmail: ((kid.parents || [])[0] || {}).email || '',
        pickup: ours(kid.pickup).map(function (row) { return { name: row.name || '', phone: row.phone || '', relation: row.relation || '' }; }),
        mayNot: (kid.mayNot || []).map(function (row) { return { name: row.name || '', note: row.note || '', old: true }; }),
      },
    };
    form.base = JSON.parse(JSON.stringify(form.values));
    opener = from || '';
    ctx.side.focusOn('gk-title');
    ctx.render();
  }
  function trimmed(list, keys) {
    return list.map(function (row) { var out = {}; keys.forEach(function (key) { out[key] = String(row[key] || '').trim(); }); return out; }).filter(function (row) { return keys.some(function (key) { return row[key]; }); });
  }
  /** Only what is different from when the form was opened. */
  function changes() {
    var v = form.values;
    var b = form.base;
    var out = {};
    ['allergies', 'medicalNotes', 'grade', 'school', 'arrives', 'emergencyName', 'emergencyPhone', 'waiverOn', 'waiverNote', 'note'].concat(form.kid.memberId || !form.how.may.addKid ? [] : ['first', 'last', 'birthDate', 'age', 'parentName', 'parentPhone', 'parentEmail']).forEach(function (key) {
      if (String(v[key]).trim() !== String(b[key]).trim()) out[key] = String(v[key]).trim();
    });
    if ('age' in out) out.age = out.age === '' ? null : Number(out.age);
    if ('waiverOn' in out && !out.waiverOn) out.waiverOn = null;
    if ('birthDate' in out && !out.birthDate) out.birthDate = null;
    if (v.noAllergies) { delete out.allergies; out.noAllergies = true; }
    if (v.days.join() !== b.days.join()) out.days = v.days.slice();
    if (JSON.stringify(trimmed(v.pickup, ['name', 'phone', 'relation'])) !== JSON.stringify(trimmed(b.pickup, ['name', 'phone', 'relation']))) out.pickup = trimmed(v.pickup, ['name', 'phone', 'relation']);
    if (JSON.stringify(trimmed(v.mayNot, ['name', 'note'])) !== JSON.stringify(trimmed(b.mayNot, ['name', 'note']))) out.mayNot = trimmed(v.mayNot, ['name', 'note']);
    // `full`: staff said that this is the full name. The server asks about it with one space between the words.
    if (out.mayNot) out.mayNot.forEach(function (row) { if (form.full.indexOf(row.name.replace(/\s+/g, ' ')) >= 0) row.full = true; });
    return out;
  }
  function saveForm(ctx) {
    var mine = form;
    if (!mine || mine.busy) return;
    var change = changes();
    if (!Object.keys(change).length) { close(ctx); return; }
    if ((change.pickup || []).concat(change.mayNot || []).some(function (row) { return !row.name; })) { mine.bad = 'A person on a list has no name. Type the name, or press Remove.'; ctx.side.focusOn('gk-bad'); ctx.render(); return; }
    mine.busy = true;
    mine.bad = mine.now = mine.ask = '';
    ctx.render();
    var who = mine.kid.kidId ? { kidId: mine.kid.kidId } : { memberId: mine.kid.memberId || mine.how.memberId };
    var at = (mine.kid.waiver || {}).at;
    if (at) who.waiverAt = at;
    send(ctx, '/v1/goninja/kids', { method: 'POST', body: Object.assign(who, { version: mine.kid.version || null }, change) }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.kid) {
        if (mine.how.changed) mine.how.changed(childAt(res.body.kid, at));
        if (form === mine) close(ctx);
        ctx.render();
        return;
      }
      if (codeOf(res) === 'changed' && res.body.kid) {
        // What was typed stays. The next Save is against what the other person saved, so say what that is.
        var fresh = childAt(res.body.kid, at);
        mine.now = nowWords(mine, fresh);
        mine.kid = Object.assign({}, fresh, { visit: mine.kid.visit });
        if (mine.how.changed) mine.how.changed(fresh);
      }
      if (codeOf(res) === 'is_full_name') mine.ask = String(res.body.ask || '');
      mine.bad = silent(res) ? UNSURE + ' Press Save again.' : said(res, 'This was not saved. Try again.');
      if (form === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  function nowWords(mine, kid) {
    var was = mine.kid;
    var names = function (list) { return (list || []).filter(function (row) { return row && row.name; }).map(function (row) { return [row.name, row.relation ? '(' + row.relation + ')' : '', row.phone, row.note].filter(Boolean).join(' '); }).join(', ') || NOTHING; };
    var all = [['Allergies', function (k) { return (k.allergies || []).map(function (row) { return row.text; }).join('. ') || (k.noAllergiesOn ? 'No allergies' : NOTHING); }], ['Who can pick up', function (k) { return names(k.pickup); }], ['May not pick up', function (k) { return names(k.mayNot); }],
      ['Grade', function (k) { return k.grade || 'Not set yet'; }], ['School', function (k) { return k.school || 'Not set yet'; }], ['Getting here', function (k) { return k.arrives || 'Not set yet'; }], ['Days', function (k) { return DAYS.filter(function (day) { return (k.days || []).indexOf(day[0]) >= 0; }).map(function (day) { return day[2]; }).join(', ') || EVERY_DAY; }], ['Note', function (k) { return k.note || NOTHING; }],
      ['Emergency', function (k) { return names(k.emergency); }], ['Waiver', function (k) { var w = k.waiver || {}; return [w.on ? 'signed ' + dayText(w.on, { month: 'short', day: 'numeric', year: 'numeric' }) : '', w.note].filter(Boolean).join(', ') || NOTHING; }],
      ['Child', function (k) { return fullName(k); }], ['Birthday', function (k) { return k.birthDate ? dayText(k.birthDate, { month: 'short', day: 'numeric', year: 'numeric' }) : NOTHING; }], ['Age', function (k) { return k.age == null || k.age === '' ? NOTHING : String(k.age); }],
      ['Parent', function (k) { return (k.parents || []).filter(function (row) { return row && row.name; }).map(function (row) { return [row.name, row.phone, row.email].filter(Boolean).join(' '); }).join(', ') || NOTHING; }]];
    return all.filter(function (row) { return row[1](was) !== row[1](kid); }).map(function (row) { return row[0] + ': ' + row[1](kid); }).join('\n');
  }
  function field(ctx, id, label, value, attrs) {
    return '<label for="gk-f-' + id + '">' + label + '<input id="gk-f-' + id + '" value="' + ctx.esc(value) + '" autocomplete="off"' + (attrs || ' maxlength="200"') + '></label>';
  }
  /** Used by the form here and by "Add a child" in camps-desk.js. */
  function peopleRows(ctx, list, kind, mayRemove, mayName) {
    return list.map(function (row, index) {
      var locked = kind === 'mayNot' && row.old && !mayRemove;
      var no = index + 1;
      return '<fieldset class="gn-who"><legend class="gn-sr">' + (kind === 'mayNot' ? 'May not pick up, person ' : 'Can pick up, person ') + no + '</legend>' +
        field(ctx, kind + '-' + index + '-name', 'Name', row.name, ' maxlength="120"' + (locked || mayName === false ? ' readonly' : '')) +
        (kind === 'mayNot' ? field(ctx, kind + '-' + index + '-note', 'Why, or where the paper is', row.note, ' maxlength="200"' + (locked ? ' readonly' : ''))
          : field(ctx, kind + '-' + index + '-phone', 'Phone', row.phone, ' type="tel" inputmode="tel" maxlength="40"') + field(ctx, kind + '-' + index + '-relation', 'Who is it?', row.relation, ' maxlength="60" placeholder="Aunt, neighbor"')) +
        (locked ? '<p class="gn-quiet">Only an owner or a manager can change this name.</p>' : button(ctx, 'gk-drop', 'Remove<span class="gn-sr"> person ' + no + '</span>', { 'data-list': kind, 'data-at': index }, 'textbtn')) + '</fieldset>';
    }).join('') + (mayName === false ? '<p class="gn-quiet">Somebody may NOT pick up this child. Only the front desk can add a person or change a name here.</p>' : list.length < MOST ? button(ctx, 'gk-add', kind === 'mayNot' ? 'Add a name' : 'Add a person', { id: 'gk-add-' + kind, 'data-list': kind }, 'big') : '<p class="gn-quiet">Ten names is the most.</p>');
  }
  function factsHtml(ctx, v, kid, how) {
    var esc = ctx.esc;
    var fromPage = (kid.allergies || []).filter(function (row) { return row.from === 'student'; }).map(function (row) { return row.text; });
    var pagePickup = (kid.pickup || []).filter(function (row) { return row.from === 'student'; });
    var barred = (kid.parents || []).concat(kid.pickup || []).filter(function (row) { return row.barred && row.name; }).map(function (row) { return row.name; }).filter(function (name, at, list) { return list.indexOf(name) === at; });
    var some = guarded(kid); // somebody may NOT pick up
    var mayName = how.may.pickupNames !== false || !some;
    return '<section class="gn-part"><h3>Allergies and medical</h3>' +
      (fromPage.length ? '<p class="gn-line">' + allergyHtml(ctx, { allergies: [{ text: fromPage.join('. ') }] }) + ' <span class="gn-quiet">This is on the student’s page. Change it there.</span></p>' : '') +
      '<label for="gk-f-allergies">What Go Ninja must know<textarea id="gk-f-allergies" rows="2" maxlength="500"' + (v.noAllergies ? ' disabled' : '') + '>' + esc(v.allergies) + '</textarea></label>' +
      (kid.noAllergiesOn && !v.noAllergies ? '<p class="gn-quiet">No allergies. A parent told us on ' + dayText(String(kid.noAllergiesOn).slice(0, 10)) + '.</p>' : '') +
      (fromPage.length ? '' : '<label class="gn-tick"><input type="checkbox" id="gk-f-noAllergies"' + (v.noAllergies ? ' checked' : '') + '> No allergies. A parent told us today.</label>') +
      '<label for="gk-f-medicalNotes">Dietary restrictions, medications, or other medical notes <small>(optional)</small><textarea id="gk-f-medicalNotes" rows="2" maxlength="4000">' + esc(v.medicalNotes) + '</textarea></label>' +
      '<p class="gn-quiet">Shown only to staff. Allergies go in the box above.</p></section>' +
      '<section class="gn-part"><h3>Who can pick up</h3><p class="gn-quiet">' + (people(kid.parents).length || !barred.length ? 'Parents can always pick up' + (people(kid.parents).length ? ': ' + esc(people(kid.parents).join(', ')) : '') + '. ' : '') + (mayName ? 'Add anybody else.' + (some ? ' Type the first and last name. “Dad” or “Grandpa” needs a photo ID every time.' : '') : '') + '</p>' + toldHtml(ctx, kid) +
      (people(pagePickup).length ? '<p class="gn-quiet">On the student’s page: ' + esc(people(pagePickup).join(', ')) + '. Change it there.</p>' : '') +
      (barred.length ? '<p class="gn-no">' + ctx.icon('x') + '<span>' + esc(barred.join(', ')) + ' may NOT pick up. The name is on the list below.</span></p>' : '') + peopleRows(ctx, v.pickup, 'pickup', true, mayName) + '</section>' +
      '<section class="gn-part"><h3>May NOT pick up</h3><p class="gn-quiet">First and last name. “Dad” cannot stop anybody. If you do not know the name yet, write it in “Other note”.</p>' + peopleRows(ctx, v.mayNot, 'mayNot', how.may.takeOffMayNot) + '</section>' +
      '<section class="gn-part"><h3>School</h3><div class="gn-two">' + field(ctx, 'grade', 'Grade', v.grade, ' maxlength="40"') + field(ctx, 'school', 'School', v.school, ' maxlength="120"') + '</div>' +
      field(ctx, 'arrives', 'Getting here', v.arrives, ' maxlength="120" placeholder="Bus 12, dropped off, we walk over"') +
      (how.days ? '<div class="gn-field"><span id="gk-days-label">Days</span><div class="gn-seg" role="group" aria-labelledby="gk-days-label">' + DAYS.map(function (day) {
        var on = v.days.indexOf(day[0]) >= 0;
        return '<button type="button" id="gk-day-' + day[0] + '" data-act="gk-day" data-day="' + day[0] + '" class="' + (on ? 'on' : '') + '" aria-pressed="' + on + '" aria-label="' + day[2] + '">' + day[1] + '</button>';
      }).join('') + '</div>' + (v.days.length ? '' : '<p class="gn-quiet">No day chosen means every school day, Monday to Friday.</p>') + '</div>' : '') + '</section>' +
      '<section class="gn-part"><h3>Emergency and waiver</h3><div class="gn-two">' + field(ctx, 'emergencyName', 'Who to call', v.emergencyName, ' maxlength="120"') + field(ctx, 'emergencyPhone', 'Phone', v.emergencyPhone, ' type="tel" inputmode="tel" maxlength="40"') + '</div>' +
      '<div class="gn-two">' + field(ctx, 'waiverOn', 'Waiver signed on', v.waiverOn, ' type="date"') + field(ctx, 'waiverNote', 'Note about the waiver', v.waiverNote) + '</div>' + (waiverTold(kid) ? '<p class="gn-quiet">' + esc(waiverTold(kid)) + '. It does not count yet.</p>' : '') +
      '<label for="gk-f-note">Other note<textarea id="gk-f-note" rows="' + (String(v.note).length > 160 ? 6 : 2) + '" maxlength="4000">' + esc(v.note) + '</textarea></label></section>';
  }
  /** The way back from "No, two children". */
  function apartHtml(ctx) {
    var list = form.kid.apart || [];
    if (!list.length || !form.how.may.same) return '';
    return '<section class="gn-part"><h3>Said to be another child</h3><p class="gn-quiet">Allergies and pickup names of these do not show for ' + ctx.esc(form.kid.first || 'this child') + '.</p>' + list.map(function (twin, at) {
      var has = (twin.allergies || []).concat((twin.mayNot || []).map(function (who) { return 'May NOT pick up: ' + who.name; }));
      return '<div class="gn-who"><p class="gn-line"><strong>' + ctx.esc(titled(twin)) + '</strong></p>' + (has.length ? '<p class="gn-no">' + ctx.icon('alert') + '<span>' + ctx.esc(has.join('. ')) + '</span></p>' : '<p class="gn-quiet">No allergy and no name on that entry.</p>') +
        button(ctx, 'gk-apart', 'This may be the same child after all', { 'data-at': at, disabled: form.busy }, 'textbtn') + '</div>';
    }).join('') + '</section>';
  }
  function formBody(ctx) {
    var v = form.values;
    var own = !form.kid.memberId && form.how.may.addKid;
    return (form.bad ? '<div class="gn-wrong box" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(form.bad) + (form.now ? '<br><strong>Now on file</strong><br>' + ctx.esc(form.now).replace(/\n/g, '<br>') : '') + '</span></div>' : '') +
      (form.ask ? button(ctx, 'gk-full', 'Yes, ' + ctx.esc(form.ask) + ' is the full name', { id: 'gk-full', disabled: form.busy }, 'big') : '') +
      (own ? '<section class="gn-part"><h3>Child and parent</h3><div class="gn-two">' + field(ctx, 'first', 'First name', v.first, ' maxlength="80"') + field(ctx, 'last', 'Last name', v.last, ' maxlength="80"') + '</div><div class="gn-two">' +
        field(ctx, 'birthDate', 'Birthday', v.birthDate, ' type="date"') + field(ctx, 'age', 'Or age', v.age, ' type="number" inputmode="numeric" min="2" max="17"') + '</div>' + field(ctx, 'parentName', 'Parent', v.parentName, ' maxlength="120"') + '<div class="gn-two">' +
        field(ctx, 'parentPhone', 'Parent phone', v.parentPhone, ' type="tel" inputmode="tel" maxlength="40"') + field(ctx, 'parentEmail', 'Parent email', v.parentEmail, ' type="email" inputmode="email" maxlength="200"') + '</div></section>' : '') +
      factsHtml(ctx, v, form.kid, form.how) + apartHtml(ctx) +
      (form.leave ? leaveHtml(ctx, 'gk-leave') : '<div class="gn-foot">' + button(ctx, 'gk-close', 'Close', { disabled: form.busy }, 'big') + button(ctx, 'gk-save', form.busy ? 'Saving' : 'Save', { disabled: form.busy }, 'big primary') + '</div>');
  }
  function leaveHtml(ctx, act) {
    return '<div class="gn-foot ask" role="alert"><strong>What you typed is not saved.</strong>' + button(ctx, act, 'Close without saving', { 'data-yes': '1' }, 'big') + button(ctx, act, 'Keep typing', { id: act + '-no' }, 'big primary') + '</div>';
  }
  /** "Keep typing" puts the cursor back in the box it was in. */
  function keepTyping(ctx) { ctx.side.focusOn(lastBox && root.document.getElementById(lastBox) ? lastBox : 'gk-title'); }
  /** Writes one box of the form into `v`. True when it knew the box. */
  function typed(v, target) {
    var id = String(target.id || '').replace(/^gk-f-/, '');
    if (id === target.id) return false;
    var part = id.split('-');
    if (part.length === 3 && v[part[0]] && v[part[0]][Number(part[1])]) v[part[0]][Number(part[1])][part[2]] = target.value;
    else if (target.type === 'checkbox') v[id] = target.checked;
    else if (id in v) v[id] = target.value;
    else return false;
    return true;
  }
  /** Add, Remove and the days. True when it was one of these. */
  function listTap(act, el, v, ctx) {
    var list = el.getAttribute('data-list');
    if (act === 'gk-add') { v[list].push(list === 'mayNot' ? { name: '', note: '' } : { name: '', phone: '', relation: '' }); ctx.side.focusOn('gk-f-' + list + '-' + (v[list].length - 1) + '-name'); }
    else if (act === 'gk-drop') { v[list].splice(Number(el.getAttribute('data-at')), 1); ctx.side.focusOn('gk-add-' + list); }
    else if (act === 'gk-day') { var day = el.getAttribute('data-day'); v.days = DAYS.map(function (row) { return row[0]; }).filter(function (id) { return (v.days.indexOf(id) >= 0) !== (id === day); }); }
    else return false;
    return true;
  }

  function dialog(ctx) {
    if (pair) return sheetHtml(ctx, 'Is this one child?', pairBody(ctx), 'gk-close', true);
    if (sheet && rows[sheet.key] && rows[sheet.key].kid.visit) return sheetHtml(ctx, 'Who is picking up ' + ctx.esc(rows[sheet.key].kid.first || 'this child') + '?', sheetBody(ctx), 'gk-close');
    if (form) return sheetHtml(ctx, ctx.esc(titled(form.kid)), formBody(ctx), 'gk-close', true);
    return '';
  }
  function close(ctx) {
    if (opener) ctx.side.focusOn(opener);
    sheet = null; form = null; pair = null; opener = '';
  }
  /** True while something is typed that was not saved. Leaving the CRM asks first. */
  function dirty() { return !!(form && Object.keys(changes()).length) || !!(sheet && ((sheet.name || '').trim() || sheet.ask && (sheet.ask.what + sheet.ask.who).trim())); }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('gk-') !== 0) return false;
    if (act === 'gk-note') { var noted = el.getAttribute('data-id'); allOf[noted] = !allOf[noted]; ctx.render(); return true; }
    var key = el.getAttribute('data-key');
    if (key && early(key)) return true;
    if (act === 'gk-here' || act === 'gk-back') {
      var how = rows[key] && rows[key].how;
      var last = how && rows[key].kid.visit;
      if (how) saveVisit(ctx, key, '/v1/goninja/visits', Object.assign(how.spotId ? { program: 'session', spotId: how.spotId } : { program: how.program, memberId: how.memberId }, act === 'gk-back' && last ? { again: last.id } : {}));
      return true;
    }
    if (act === 'gk-undo-here' || act === 'gk-undo-left') {
      var visit = rows[key] && rows[key].kid.visit;
      if (visit) saveVisit(ctx, key, '/v1/goninja/visits/' + encodeURIComponent(visit.id) + '/undo', { what: act === 'gk-undo-left' ? 'left' : 'here' });
      return true;
    }
    if (act === 'gk-pick') openSheet(ctx, key, el.id);
    else if (act === 'gk-by') pickedUp(ctx, el.getAttribute('data-name'), false);
    else if (act === 'gk-not') {
      sheet.isNot = sheet.isNot.concat(sheet.near);
      pickedUp(ctx, sheet.tried.name, sheet.tried.box && saidYes(rows[sheet.key].kid), sheet.tried.box);
    }
    else if (act === 'gk-check-save') pickedUp(ctx, sheet.tried.name, sheet.tried.yes, sheet.tried.box);
    else if (act === 'gk-same') openPair(ctx, el);
    else if (act === 'gk-same-no' && pair && !pair.sure && lost().length) { pair.sure = true; ctx.side.focusOn('gk-sure'); ctx.render(); }
    else if (act === 'gk-sure-back') { pair.sure = false; ctx.side.focusOn('gk-title'); ctx.render(); }
    else if (act === 'gk-same-yes' || act === 'gk-same-no') savePair(ctx, act === 'gk-same-yes');
    else if (act === 'gk-apart') askAgain(ctx, Number(el.getAttribute('data-at')));
    else if (act === 'gk-other-open') { sheet.other = true; ctx.side.focusOn('gk-other'); ctx.render(); }
    else if (act === 'gk-other-save') pickedUp(ctx, String(sheet.name || '').trim(), saidYes(rows[sheet.key].kid), true);
    else if (act === 'gk-close') {
      if ((sheet && sheet.busy) || (form && form.busy) || (pair && pair.busy)) return true;
      // X, Escape and Back do not answer the question. Only its own two buttons do.
      if (form && Object.keys(changes()).length) { form.leave = true; ctx.side.focusOn('gk-leave-no'); } else close(ctx);
      ctx.render();
    }
    else if (act === 'gk-leave') { if (el.getAttribute('data-yes')) close(ctx); else { form.leave = false; keepTyping(ctx); } ctx.render(); }
    else if (act === 'gk-full') { if (!form.busy) form.full.push(form.ask); saveForm(ctx); }
    else if (act === 'gk-save') saveForm(ctx);
    else { var v = form && form.values; if (v) { listTap(act, el, v, ctx); ctx.render(); } }
    return true;
  }
  function onInput(target, ctx) {
    if (target.id === 'gk-other' && sheet) { renamed(ctx, target.value); return true; }
    if (/^gk-check-(what|who)$/.test(target.id) && sheet && sheet.ask) { sheet.ask[target.id.slice(9)] = target.value; return true; }
    if (target.id === 'gk-yes' && sheet) { sheet.yes = target.checked; sheet.yesFor = sheet.name; return true; }
    if (target.id === 'gk-saw' && sheet) { sheet.saw = target.checked; return true; }
    var v = form && form.values;
    if (!v || !typed(v, target)) return false;
    if (target.id === 'gk-f-noAllergies') ctx.render();
    return true;
  }
  function reset() { cache = {}; busy = {}; wrong = {}; rows = {}; twins = {}; held = {}; pressed = {}; quiet = 0; sheet = null; form = null; pair = null; opener = lastBox = ''; }

  /** Leaving the CRM with something typed: the browser asks first, in its own words. */
  if (root.addEventListener) root.addEventListener('beforeunload', function (event) {
    if (!dirty() && !(root.CrmCampsDesk && root.CrmCampsDesk.dirty()) && !(root.CrmAfterSchoolSpots && root.CrmAfterSchoolSpots.dirty())) return;
    event.preventDefault();
    event.returnValue = '';
  });

  if (root.document && root.document.addEventListener) root.document.addEventListener('focusin', function (event) {
    var id = String((event.target && event.target.id) || '');
    if (/^(gk|cd)-f-/.test(id)) lastBox = id;
  });

  /** Escape closes the sheet on top, and Tab stays inside it. */
  if (root.document && root.document.addEventListener) root.document.addEventListener('keydown', function (event) {
    var open = root.document.querySelectorAll ? root.document.querySelectorAll('.gn-sheet') : [];
    var top = open[open.length - 1];
    if (!top) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); top.querySelector('.gn-x').click(); return; }
    if (event.key !== 'Tab') return;
    var can = [].filter.call(top.querySelectorAll('.panel button, .panel input, .panel textarea, .panel select, .panel a[href]'), function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!can.length) return;
    var at = can.indexOf(root.document.activeElement);
    if (event.shiftKey ? at <= 0 : at === can.length - 1 || at < 0) {
      if (at < 0 && !event.shiftKey && root.document.activeElement && root.document.activeElement.id === 'gk-title') return;
      event.preventDefault();
      can[event.shiftKey ? can.length - 1 : 0].focus();
    }
  }, true);

  root.CrmGnKid = {
    allergyHtml: allergyHtml, parentContactHtml: parentContactHtml, pickupHtml: pickupHtml, schoolHtml: schoolHtml, daysHtml: daysHtml, visitHtml: visitHtml, openForm: openForm, dialog: dialog, handle: handle, onInput: onInput, reset: reset,
    // shared by the other Go Ninja pages
    notNames: notNames,
    DAYS: DAYS, NOTHING: NOTHING, UNSURE: UNSURE, said: said, codeOf: codeOf, silent: silent, dayText: dayText, clock: clock, clockOf: clockOf, dayOf: dayOf, plural: plural, newKey: newKey, fullName: fullName, titled: titled,
    youngWords: youngWords, agesWords: agesWords, ask: ask, forget: forget, stale: stale, each: each, kept: kept, refresh: refresh, again: again, send: send, seek: seek, foundId: foundId, steady: steady, fresh: fresh, dirty: dirty, sameButton: sameButton, alsoSaid: alsoSaid, toldWords: toldWords, toldMedical: toldMedical, twinWords: twinWords, twinNot: twinNot, waiverTold: waiverTold, sureParents: sureParents, halfName: halfName, halfNameWords: halfNameWords, otherName: otherName, noteHtml: noteHtml, askPair: askPair, people: people, errorHtml: errorHtml, button: button, sheetHtml: sheetHtml, leaveHtml: leaveHtml, keepTyping: keepTyping, factsHtml: factsHtml, field: field,
  };
})(typeof window !== 'undefined' ? window : globalThis);
