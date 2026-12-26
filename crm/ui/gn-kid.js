/* One child on the Go Ninja side: allergy and pickup words, check in, picked up by whom, undo,
 * and the form for the facts. After School, camps and Parent Night Out all use it.
 * A missing fact always says "Nothing on file". */
(function (root) {
  var NOTHING = 'Nothing on file';
  var UNSURE = 'We could not reach the CRM. We do not know if this was saved.';
  var DAYS = [['mon', 'Mon', 'Monday'], ['tue', 'Tue', 'Tuesday'], ['wed', 'Wed', 'Wednesday'], ['thu', 'Thu', 'Thursday'], ['fri', 'Fri', 'Friday']];
  var MOST = 10; // names on one list

  var cache = {};
  var busy = {};    // a visit that is being saved
  var wrong = {};   // what the server said about it
  var rows = {};    // what a tap needs: the child and what to do after
  var sheet = null; // who is picking up
  var form = null;  // the facts form
  var opener = '';  // where the cursor goes back to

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
    if (had && (had.busy || had.state === 'error' || Date.now() - had.at < 60000)) return had;
    var row = { at: Date.now(), busy: true, state: had && had.body ? 'ready' : 'loading', body: had ? had.body : null, message: '' };
    cache[key] = row;
    ctx.api(path).then(function (res) {
      if (cache[key] !== row) return;
      row.busy = false;
      row.at = Date.now();
      if (res && res.ok && res.body && (!list || Array.isArray(res.body[list]))) { row.state = 'ready'; row.body = res.body; row.body.may = row.body.may || {}; row.message = ''; }
      else if (row.body && silent(res)) row.message = 'This list is from before. The CRM did not answer just now.';
      else { row.state = 'error'; row.body = null; row.message = silent(res) ? 'The CRM did not answer. Check the internet.' : said(res, 'This list did not load.'); }
      ctx.render();
    });
    return row;
  }
  function forget(start) { Object.keys(cache).forEach(function (key) { if (key.indexOf(start) === 0) delete cache[key]; }); }
  /** Read again at the next draw, with the old list on screen until then. */
  function stale(start) { Object.keys(cache).forEach(function (key) { if (key.indexOf(start) === 0 && !cache[key].busy) { cache[key].at = 0; if (cache[key].state === 'error') delete cache[key]; } }); }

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
    var list = (kid.allergies || []).map(function (row) { return row.text; }).filter(Boolean);
    if (list.length) return '<span class="gn-allergy">' + ctx.icon('alert') + '<span>' + (cell ? '<span class="gn-sr">Allergy: </span>' : 'Allergy: ') + ctx.esc(list.join('. ')) + '</span></span>';
    if (kid.noAllergiesOn) return '<span class="gn-quiet">No allergies. A parent told us on ' + dayText(String(kid.noAllergiesOn).slice(0, 10)) + '.</span>';
    return '<span class="gn-missing">' + (cell ? '' : 'Allergies: ') + NOTHING + '</span>';
  }
  function people(list, word) { return (list || []).filter(function (row) { return row && row.name; }).map(function (row) { return row.name + (word || row.relation ? ' (' + (word || row.relation) + ')' : ''); }); }
  function pickupHtml(ctx, kid, cell) {
    var parents = people(kid.parents, 'parent');
    var others = people(kid.pickup);
    var no = people(kid.mayNot).map(function (name) { return name.replace(/ \(.*$/, ''); });
    var lead = cell ? '' : 'Pickup: ';
    // A parent is known from the family. Who else may come is a fact of its own, and it can be missing.
    var words = parents.concat(others).join(', ');
    return '<span class="gn-pickup">' + (words ? lead + ctx.esc(words) + (others.length ? '' : '. <span class="gn-missing">Others: ' + NOTHING + '</span>') : '<span class="gn-missing">' + lead + NOTHING + '</span>') + '</span>' +
      (no.length ? '<span class="gn-no">' + ctx.icon('x') + '<span>May NOT pick up: ' + ctx.esc(no.join(', ')) + '</span></span>' : '');
  }
  function schoolHtml(ctx, kid) {
    return [['Grade', kid.grade], ['School', kid.school], ['Getting here', kid.arrives]].map(function (row) {
      return '<span class="gn-fact"><span>' + row[0] + ':</span> ' + (row[1] ? ctx.esc(row[1]) : '<span class="gn-missing">Not set yet</span>') + '</span>';
    }).join('');
  }
  function daysHtml(kid) {
    if (!kid.days || !kid.days.length) return '<span class="gn-missing">Not set yet</span>';
    var words = DAYS.filter(function (day) { return kid.days.indexOf(day[0]) >= 0; }).map(function (day) { return day[2]; });
    return '<span class="gn-days" role="img" aria-label="' + words.join(', ') + '">' + DAYS.map(function (day) { return '<i class="' + (kid.days.indexOf(day[0]) >= 0 ? 'on' : '') + '">' + day[1].charAt(0) + '</i>'; }).join('') + '</span>';
  }

  /* ---- here, picked up, undo ---- */
  function keyOf(how) { return how.program + '-' + (how.spotId || how.memberId); }
  /** how: { program, memberId, spotId, canCheckIn, changed(visit) } */
  function visitHtml(ctx, kid, how) {
    var key = keyOf(how);
    var visit = kid.visit;
    var name = ctx.esc(kid.first || 'this child');
    rows[key] = { kid: kid, how: how };
    var bad = wrong[key] ? '<span class="gn-wrong" role="alert">' + ctx.icon('alert') + '<span>' + ctx.esc(wrong[key]) + '</span></span>' : '';
    function act(what, label, cls, hidden) { return button(ctx, what, label + (hidden ? '<span class="gn-sr"> ' + hidden + '</span>' : ''), { id: what + '-' + key, 'data-key': key, disabled: !!busy[key] }, cls); }
    var html;
    if (!visit) html = how.canCheckIn ? act('gk-here', busy[key] ? 'Saving' : 'Check in', 'gn-in', name) : '';
    else if (!visit.leftAt) {
      html = '<span class="gn-state here">' + ctx.icon('check') + '<span>Here since ' + clockOf(visit.arrivedAt) + '</span></span>' +
        (how.canCheckIn ? act('gk-pick', 'Picked up', 'gn-in out', name) + act('gk-undo-here', 'Undo', 'gn-undo', 'the check-in of ' + name) : '');
    } else {
      html = '<span class="gn-state left"><span>Picked up ' + clockOf(visit.leftAt) + (visit.pickedUpBy ? ' by ' + ctx.esc(visit.pickedUpBy) : '') + '</span></span>' +
        (visit.releasedBy ? '<span class="gn-quiet">Saved by ' + ctx.esc(visit.releasedBy) + '</span>' : '') + (how.canCheckIn ? act('gk-undo-left', 'Undo', 'gn-undo', 'the pickup of ' + name) : '');
    }
    return '<div class="gn-visit">' + html + bad + '</div>';
  }

  function saveVisit(ctx, key, path, body, done) {
    var row = rows[key];
    if (!row || busy[key]) return;
    busy[key] = true;
    delete wrong[key];
    ctx.render();
    ctx.api(path, { method: 'POST', body: body }).then(function (res) {
      delete busy[key];
      var fresh = res && res.body && 'visit' in res.body;
      if (fresh) { row.kid.visit = res.body.visit; if (res.ok && res.body.kidId) row.kid.kidId = res.body.kidId; if (row.how.changed) row.how.changed(res.body.visit); }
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
    sheet = { key: key, other: false, name: '', yes: false, bad: '', stop: false, busy: false };
    opener = from || '';
    ctx.side.focusOn('gk-title');
    ctx.render();
  }
  function pickedUp(ctx, name, yes) {
    var row = rows[sheet.key];
    if (!row || !row.kid.visit) return;
    var mine = sheet;
    mine.busy = true;
    mine.bad = '';
    saveVisit(ctx, mine.key, '/v1/goninja/visits/' + encodeURIComponent(row.kid.visit.id) + '/left', { name: name, parentSaidYes: !!yes }, function (bad, res) {
      mine.busy = false;
      if (sheet !== mine) { if (bad) wrong[mine.key] = bad; return; }
      if (!bad) { close(ctx); ctx.side.focusOn('gk-undo-left-' + mine.key, true); return; }
      mine.stop = codeOf(res) === 'may_not_pick_up';
      // Somebody else already saved it. The new line on the page says who, so the sheet closes.
      if (codeOf(res) === 'already_picked_up' || codeOf(res) === 'changed') { wrong[mine.key] = bad; close(ctx); return; }
      if (codeOf(res) === 'not_on_list') { mine.other = true; if (!mine.name) mine.name = name; }
      mine.bad = bad;
      ctx.side.focusOn('gk-bad');
    });
  }
  function phoneLink(ctx, phone) { return phone ? '<a href="tel:' + ctx.esc(String(phone).replace(/[^+\d]/g, '')) + '">' + ctx.esc(phone) + '</a>' : ''; }
  function sheetBody(ctx) {
    var row = rows[sheet.key];
    var kid = row.kid;
    var esc = ctx.esc;
    var no = (kid.mayNot || []).filter(function (who) { return who.name; });
    var list = (kid.parents || []).filter(function (who) { return who.name; }).map(function (who) { return { name: who.name, words: 'Parent', phone: who.phone }; })
      .concat((kid.pickup || []).filter(function (who) { return who.name; }).map(function (who) { return { name: who.name, words: who.relation || 'On the pickup list', phone: who.phone }; }));
    var seen = {};
    list = list.filter(function (who) { var key = who.name.toLowerCase().trim(); if (seen[key]) return false; seen[key] = true; return true; });
    return (no.length ? '<div class="gn-stop" role="note">' + ctx.icon('x') + '<div>' + no.map(function (who) { return '<strong>May NOT pick up: ' + esc(who.name) + '</strong>' + (who.note ? '<span>' + esc(who.note) + '</span>' : ''); }).join('') + '</div></div>' : '') +
      '<p class="gn-line">' + allergyHtml(ctx, kid) + '</p>' +
      (sheet.bad ? '<div class="gn-wrong box' + (sheet.stop ? ' stop' : '') + '" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + esc(sheet.bad) + '</span></div>' : '') +
      (list.length ? '<div class="gn-people">' + list.map(function (who, index) {
        return button(ctx, 'gk-by', '<strong>' + esc(who.name) + '</strong><span>' + esc([who.words, who.phone].filter(Boolean).join(' · ')) + '</span>', { id: 'gk-by-' + index, 'data-name': who.name, disabled: sheet.busy }, 'gn-person');
      }).join('') + '</div>' : '<p class="gn-missing">Pickup: ' + NOTHING + '. Ask for the name, and call the parent first.</p>') +
      (sheet.other || !list.length ? '<div class="gn-other"><label for="gk-other">First and last name of the person who is here<input id="gk-other" autocomplete="off" maxlength="120" value="' + esc(sheet.name) + '"></label>' +
        '<p class="gn-quiet">Look at an ID. ' + ((kid.parents || []).filter(function (who) { return who.phone; }).map(function (who) { return 'Call ' + esc(who.name) + ': ' + phoneLink(ctx, who.phone); }).join('. ') || 'No parent phone on file') + '.</p>' +
        '<label class="gn-tick"><input type="checkbox" id="gk-yes"' + (sheet.yes ? ' checked' : '') + '> I called the parent. The parent said yes.</label>' +
        button(ctx, 'gk-other-save', sheet.busy ? 'Saving' : 'Picked up', { disabled: sheet.busy }, 'big primary') + '</div>'
        : button(ctx, 'gk-other-open', 'Somebody else', { disabled: sheet.busy }, 'big'));
  }

  /* ---- the facts form ----
   * how: { memberId, may, days: true for After School, changed(kid) } */
  function openForm(ctx, kid, how, from) {
    var ours = function (list) { return (list || []).filter(function (row) { return row.from !== 'student'; }); };
    var emergency = ours(kid.emergency)[0] || {};
    form = {
      kid: kid, how: how, busy: false, bad: '', now: '', dirty: false, leave: false,
      values: {
        allergies: ours(kid.allergies).map(function (row) { return row.text; }).join('. '), noAllergies: false, grade: kid.grade || '', school: kid.school || '', arrives: kid.arrives || '', days: (kid.days || []).slice(),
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
    ['allergies', 'grade', 'school', 'arrives', 'emergencyName', 'emergencyPhone', 'waiverOn', 'waiverNote', 'note'].concat(form.kid.memberId || !form.how.may.addKid ? [] : ['first', 'last', 'birthDate', 'age', 'parentName', 'parentPhone', 'parentEmail']).forEach(function (key) {
      if (String(v[key]).trim() !== String(b[key]).trim()) out[key] = String(v[key]).trim();
    });
    if ('age' in out) out.age = out.age === '' ? null : Number(out.age);
    if ('waiverOn' in out && !out.waiverOn) out.waiverOn = null;
    if ('birthDate' in out && !out.birthDate) out.birthDate = null;
    if (v.noAllergies) { delete out.allergies; out.noAllergies = true; }
    if (v.days.join() !== b.days.join()) out.days = v.days.slice();
    if (JSON.stringify(trimmed(v.pickup, ['name', 'phone', 'relation'])) !== JSON.stringify(trimmed(b.pickup, ['name', 'phone', 'relation']))) out.pickup = trimmed(v.pickup, ['name', 'phone', 'relation']);
    if (JSON.stringify(trimmed(v.mayNot, ['name', 'note'])) !== JSON.stringify(trimmed(b.mayNot, ['name', 'note']))) out.mayNot = trimmed(v.mayNot, ['name', 'note']);
    return out;
  }
  function saveForm(ctx) {
    var mine = form;
    if (!mine || mine.busy) return;
    var change = changes();
    if (!Object.keys(change).length) { close(ctx); return; }
    if ((change.pickup || []).concat(change.mayNot || []).some(function (row) { return !row.name; })) { mine.bad = 'A person on a list has no name. Type the name, or press Remove.'; ctx.side.focusOn('gk-bad'); ctx.render(); return; }
    mine.busy = true;
    mine.bad = mine.now = '';
    ctx.render();
    var who = mine.kid.kidId ? { kidId: mine.kid.kidId } : { memberId: mine.kid.memberId || mine.how.memberId };
    ctx.api('/v1/goninja/kids', { method: 'POST', body: Object.assign(who, { version: mine.kid.version || null }, change) }).then(function (res) {
      mine.busy = false;
      if (res && res.ok && res.body && res.body.kid) {
        if (mine.how.changed) mine.how.changed(res.body.kid);
        if (form === mine) close(ctx);
        ctx.render();
        return;
      }
      if (codeOf(res) === 'changed' && res.body.kid) {
        // What was typed stays. The next Save is against what the other person saved, so say what that is.
        mine.now = nowWords(mine, res.body.kid);
        mine.kid = Object.assign({}, res.body.kid, { visit: mine.kid.visit });
        if (mine.how.changed) mine.how.changed(res.body.kid);
      }
      mine.bad = silent(res) ? UNSURE + ' Press Save again.' : said(res, 'This was not saved. Try again.');
      if (form === mine) ctx.side.focusOn('gk-bad');
      ctx.render();
    });
  }
  function nowWords(mine, kid) {
    var was = mine.kid;
    var names = function (list) { return people(list).join(', ') || NOTHING; };
    var all = [['Allergies', function (k) { return (k.allergies || []).map(function (row) { return row.text; }).join('. ') || (k.noAllergiesOn ? 'No allergies' : NOTHING); }], ['Who can pick up', function (k) { return names(k.pickup); }], ['May not pick up', function (k) { return names(k.mayNot); }],
      ['Grade', function (k) { return k.grade || 'Not set yet'; }], ['School', function (k) { return k.school || 'Not set yet'; }], ['Getting here', function (k) { return k.arrives || 'Not set yet'; }], ['Days', function (k) { return (k.days || []).join(', ') || 'Not set yet'; }], ['Note', function (k) { return k.note || NOTHING; }]];
    return all.filter(function (row) { return row[1](was) !== row[1](kid); }).map(function (row) { return row[0] + ': ' + row[1](kid); }).join('\n');
  }
  function field(ctx, id, label, value, attrs) {
    return '<label for="gk-f-' + id + '">' + label + '<input id="gk-f-' + id + '" value="' + ctx.esc(value) + '" autocomplete="off"' + (attrs || ' maxlength="200"') + '></label>';
  }
  /** Used by the form here and by "Add a child" in camps-desk.js. */
  function peopleRows(ctx, list, kind, mayRemove) {
    return list.map(function (row, index) {
      var locked = kind === 'mayNot' && row.old && !mayRemove;
      var no = index + 1;
      return '<fieldset class="gn-who"><legend class="gn-sr">' + (kind === 'mayNot' ? 'May not pick up, person ' : 'Can pick up, person ') + no + '</legend>' +
        field(ctx, kind + '-' + index + '-name', 'Name', row.name, ' maxlength="120"' + (locked ? ' readonly' : '')) +
        (kind === 'mayNot' ? field(ctx, kind + '-' + index + '-note', 'Why, or where the paper is', row.note, ' maxlength="200"' + (locked ? ' readonly' : ''))
          : field(ctx, kind + '-' + index + '-phone', 'Phone', row.phone, ' type="tel" inputmode="tel" maxlength="40"') + field(ctx, kind + '-' + index + '-relation', 'Who is it?', row.relation, ' maxlength="60" placeholder="Aunt, neighbor"')) +
        (locked ? '<p class="gn-quiet">Only an owner or a manager can change this name.</p>' : button(ctx, 'gk-drop', 'Remove<span class="gn-sr"> person ' + no + '</span>', { 'data-list': kind, 'data-at': index }, 'textbtn')) + '</fieldset>';
    }).join('') + (list.length < MOST ? button(ctx, 'gk-add', kind === 'mayNot' ? 'Add a name' : 'Add a person', { id: 'gk-add-' + kind, 'data-list': kind }, 'big') : '<p class="gn-quiet">Ten names is the most.</p>');
  }
  function factsHtml(ctx, v, kid, how) {
    var esc = ctx.esc;
    var fromPage = (kid.allergies || []).filter(function (row) { return row.from === 'student'; }).map(function (row) { return row.text; });
    var pagePickup = (kid.pickup || []).filter(function (row) { return row.from === 'student'; });
    return '<section class="gn-part"><h3>Allergies and medical</h3>' +
      (fromPage.length ? '<p class="gn-line">' + allergyHtml(ctx, { allergies: [{ text: fromPage.join('. ') }] }) + ' <span class="gn-quiet">This is on the student’s page. Change it there.</span></p>' : '') +
      '<label for="gk-f-allergies">What Go Ninja must know<textarea id="gk-f-allergies" rows="2" maxlength="500"' + (v.noAllergies ? ' disabled' : '') + '>' + esc(v.allergies) + '</textarea></label>' +
      (kid.noAllergiesOn && !v.noAllergies ? '<p class="gn-quiet">No allergies. A parent told us on ' + dayText(String(kid.noAllergiesOn).slice(0, 10)) + '.</p>' : '') +
      (fromPage.length ? '' : '<label class="gn-tick"><input type="checkbox" id="gk-f-noAllergies"' + (v.noAllergies ? ' checked' : '') + '> No allergies. A parent told us today.</label>') + '</section>' +
      '<section class="gn-part"><h3>Who can pick up</h3><p class="gn-quiet">Parents can always pick up' + ((kid.parents || []).length ? ': ' + esc(people(kid.parents).join(', ')) : '') + '. Add anybody else.</p>' +
      (pagePickup.length ? '<p class="gn-quiet">On the student’s page: ' + esc(people(pagePickup).join(', ')) + '. Change it there.</p>' : '') + peopleRows(ctx, v.pickup, 'pickup', true) + '</section>' +
      '<section class="gn-part"><h3>May NOT pick up</h3>' + peopleRows(ctx, v.mayNot, 'mayNot', how.may.takeOffMayNot) + '</section>' +
      '<section class="gn-part"><h3>School</h3><div class="gn-two">' + field(ctx, 'grade', 'Grade', v.grade, ' maxlength="40"') + field(ctx, 'school', 'School', v.school, ' maxlength="120"') + '</div>' +
      field(ctx, 'arrives', 'Getting here', v.arrives, ' maxlength="120" placeholder="Bus 12, dropped off, we walk over"') +
      (how.days ? '<div class="gn-field"><span id="gk-days-label">Days</span><div class="gn-seg" role="group" aria-labelledby="gk-days-label">' + DAYS.map(function (day) {
        var on = v.days.indexOf(day[0]) >= 0;
        return '<button type="button" id="gk-day-' + day[0] + '" data-act="gk-day" data-day="' + day[0] + '" class="' + (on ? 'on' : '') + '" aria-pressed="' + on + '" aria-label="' + day[2] + '">' + day[1] + '</button>';
      }).join('') + '</div></div>' : '') + '</section>' +
      '<section class="gn-part"><h3>Emergency and waiver</h3><div class="gn-two">' + field(ctx, 'emergencyName', 'Who to call', v.emergencyName, ' maxlength="120"') + field(ctx, 'emergencyPhone', 'Phone', v.emergencyPhone, ' type="tel" inputmode="tel" maxlength="40"') + '</div>' +
      '<div class="gn-two">' + field(ctx, 'waiverOn', 'Waiver signed on', v.waiverOn, ' type="date"') + field(ctx, 'waiverNote', 'Note about the waiver', v.waiverNote) + '</div>' +
      '<label for="gk-f-note">Other note<textarea id="gk-f-note" rows="2" maxlength="500">' + esc(v.note) + '</textarea></label></section>';
  }
  function formBody(ctx) {
    var v = form.values;
    var own = !form.kid.memberId && form.how.may.addKid;
    return (form.bad ? '<div class="gn-wrong box" id="gk-bad" role="alert" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(form.bad) + (form.now ? '<br><strong>Now on file</strong><br>' + ctx.esc(form.now).replace(/\n/g, '<br>') : '') + '</span></div>' : '') +
      (own ? '<section class="gn-part"><h3>Child and parent</h3><div class="gn-two">' + field(ctx, 'first', 'First name', v.first, ' maxlength="80"') + field(ctx, 'last', 'Last name', v.last, ' maxlength="80"') + '</div><div class="gn-two">' +
        field(ctx, 'birthDate', 'Birthday', v.birthDate, ' type="date"') + field(ctx, 'age', 'Or age', v.age, ' type="number" inputmode="numeric" min="2" max="17"') + '</div>' + field(ctx, 'parentName', 'Parent', v.parentName, ' maxlength="120"') + '<div class="gn-two">' +
        field(ctx, 'parentPhone', 'Parent phone', v.parentPhone, ' type="tel" inputmode="tel" maxlength="40"') + field(ctx, 'parentEmail', 'Parent email', v.parentEmail, ' type="email" inputmode="email" maxlength="200"') + '</div></section>' : '') +
      factsHtml(ctx, v, form.kid, form.how) +
      (form.leave ? leaveHtml(ctx, 'gk-leave') : '<div class="gn-foot">' + button(ctx, 'gk-close', 'Close', { disabled: form.busy }, 'big') + button(ctx, 'gk-save', form.busy ? 'Saving' : 'Save', { disabled: form.busy }, 'big primary') + '</div>');
  }
  function leaveHtml(ctx, act) {
    return '<div class="gn-foot ask" role="alert"><strong>What you typed is not saved.</strong>' + button(ctx, act, 'Close without saving', { 'data-yes': '1' }, 'big') + button(ctx, act, 'Keep typing', { id: act + '-no' }, 'big primary') + '</div>';
  }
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
    if (sheet && rows[sheet.key] && rows[sheet.key].kid.visit) return sheetHtml(ctx, 'Who is picking up ' + ctx.esc(rows[sheet.key].kid.first || 'this child') + '?', sheetBody(ctx), 'gk-close');
    if (form) return sheetHtml(ctx, ctx.esc(titled(form.kid)), formBody(ctx), 'gk-close', true);
    return '';
  }
  function close(ctx) {
    if (opener) ctx.side.focusOn(opener);
    sheet = null; form = null; opener = '';
  }

  /** Forms of another page that use the people rows here. It returns that form's values, or null. */
  var guest = null;

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('gk-') !== 0) return false;
    var key = el.getAttribute('data-key');
    if (act === 'gk-here') {
      var how = rows[key] && rows[key].how;
      if (how) saveVisit(ctx, key, '/v1/goninja/visits', how.spotId ? { program: 'session', spotId: how.spotId } : { program: how.program, memberId: how.memberId });
      return true;
    }
    if (act === 'gk-undo-here' || act === 'gk-undo-left') {
      var visit = rows[key] && rows[key].kid.visit;
      if (visit) saveVisit(ctx, key, '/v1/goninja/visits/' + encodeURIComponent(visit.id) + '/undo', { what: act === 'gk-undo-left' ? 'left' : 'here' });
      return true;
    }
    if (act === 'gk-pick') openSheet(ctx, key, el.id);
    else if (act === 'gk-by') pickedUp(ctx, el.getAttribute('data-name'), false);
    else if (act === 'gk-other-open') { sheet.other = true; ctx.side.focusOn('gk-other'); ctx.render(); }
    else if (act === 'gk-other-save') pickedUp(ctx, String(sheet.name || '').trim(), sheet.yes);
    else if (act === 'gk-close') {
      if ((sheet && sheet.busy) || (form && form.busy)) return true;
      if (form && !form.leave && Object.keys(changes()).length) { form.leave = true; ctx.side.focusOn('gk-leave-no'); } else close(ctx);
      ctx.render();
    }
    else if (act === 'gk-leave') { if (el.getAttribute('data-yes')) close(ctx); else form.leave = false; ctx.render(); }
    else if (act === 'gk-save') saveForm(ctx);
    else { var v = form ? form.values : guest && guest(); if (v) { listTap(act, el, v, ctx); ctx.render(); } }
    return true;
  }
  function onInput(target, ctx) {
    if (target.id === 'gk-other' && sheet) { sheet.name = target.value; return true; }
    if (target.id === 'gk-yes' && sheet) { sheet.yes = target.checked; return true; }
    var v = form ? form.values : guest && guest();
    if (!v || !typed(v, target)) return false;
    if (target.id === 'gk-f-noAllergies') ctx.render();
    return true;
  }
  function reset() { cache = {}; busy = {}; wrong = {}; rows = {}; sheet = null; form = null; opener = ''; }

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
    allergyHtml: allergyHtml, pickupHtml: pickupHtml, schoolHtml: schoolHtml, daysHtml: daysHtml, visitHtml: visitHtml, openForm: openForm, dialog: dialog, handle: handle, onInput: onInput, reset: reset,
    // shared by the other Go Ninja pages
    DAYS: DAYS, NOTHING: NOTHING, UNSURE: UNSURE, said: said, codeOf: codeOf, silent: silent, dayText: dayText, clock: clock, clockOf: clockOf, dayOf: dayOf, plural: plural, newKey: newKey, fullName: fullName, titled: titled,
    ask: ask, forget: forget, stale: stale, each: each, errorHtml: errorHtml, button: button, sheetHtml: sheetHtml, leaveHtml: leaveHtml, factsHtml: factsHtml, field: field,
    lend: function (fn) { guest = fn; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
