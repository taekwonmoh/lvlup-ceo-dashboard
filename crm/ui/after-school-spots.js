/* The spots in After School: how many are filled, who is in line, and the forms to add a student, offer a
 * spot, set a last day, and change the settings. Every price, date and number comes from the server.
 * Nothing here charges a card. */
(function (root) {
  var PATH = '/v1/goninja/after-school';
  var DAY = { weekday: 'short', month: 'short', day: 'numeric' };
  var LONG = { weekday: 'long', month: 'long', day: 'numeric' };
  var sheet = null;   // the one form that is open
  var opener = '';    // where the cursor goes back to
  var showLine = false; // the waitlist is open. It starts closed, because the list for check in is what this page is for every day
  var note = null;    // what the page says after a last day was set

  function kit() { return root.CrmGnKid; }
  function body(ctx) { return root.CrmAfterSchool.data(ctx).body; }
  function may(ctx) { return (body(ctx) || {}).may || {}; }
  function on(ctx) { var b = body(ctx); return !!(b && b.spots); }
  function line(ctx) { return kit().ask(ctx, 'after-line|' + ctx.today, PATH + '/waitlist', 'rows'); }
  function find(ctx, id) { return ((line(ctx).body || {}).rows || []).filter(function (row) { return row.id === id; })[0] || null; }

  function when(iso) { return kit().dayText(kit().dayOf(iso), DAY) + ' at ' + kit().clockOf(iso); }
  function dollars(ctx, cents) { return ctx.money(cents).replace(/\.00$/, ''); }
  function name(row) { return [row.first, row.last].filter(Boolean).join(' '); }
  function aged(row) { return name(row) + (row.age != null ? ', ' + row.age : ''); }
  function dayAfter(date) { return new Date(Date.parse(date + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10); }
  function schoolDay(date) { while ([0, 6].indexOf(new Date(date + 'T12:00:00Z').getUTCDay()) >= 0) date = dayAfter(date); return date; }
  function cents(text) { var n = Number(String(text).replace(/[$,\s]/g, '')); return String(text).trim() === '' || !isFinite(n) || n < 0 ? null : Math.round(n * 100); }
  function btn(ctx, act, label, id, cls, more) { return kit().button(ctx, 'ak-s-' + act, label, Object.assign({ id: 'ak-s-' + act + (id ? '-' + id : ''), 'data-id': id || null }, more || {}), cls); }
  function hidden(ctx, words) { return '<span class="gn-sr"> ' + ctx.esc(words) + '</span>'; }

  /* ---- the page ---- */
  function acts(ctx) {
    var b = body(ctx), s = b.spots;
    if (!b.may.add) return '';
    var add = btn(ctx, 'add', 'Add a student', '', s.free ? 'big primary' : 'big'), wait = btn(ctx, 'line', 'Add to the waitlist', '', s.free ? 'big' : 'big primary');
    return s.free ? add + wait : wait + add;
  }
  function firstWords(ctx, one) { return ctx.esc(name(one)) + (one.grade ? ', ' + ctx.esc(one.grade) + (/grade/i.test(one.grade) || !/^\d/.test(one.grade) ? '' : ' grade') : '') + (one.wantsOn ? ', wants to start ' + kit().dayText(one.wantsOn) : ''); }

  function cardHtml(ctx) {
    var k = kit(), b = body(ctx), s = b.spots, over = s.taken > s.limit;
    var parts = [k.plural(s.students, 'student') + ' now'];
    if (s.startLater) parts.push(s.startLater + (s.startLater === 1 ? ' starts' : ' start') + ' later');
    if (s.held) parts.push(k.plural(s.held, 'spot') + ' held for ' + (s.held === 1 ? 'a family' : 'families'));
    var first = s.firstInLine;
    return '<section class="gn-card gn-as" aria-labelledby="as-spots"><div class="gn-as-count"><h2 id="as-spots"><b>' + s.taken + '</b> of ' + s.limit + ' spots filled</h2>' +
      '<span class="gn-bar" aria-hidden="true"><i style="width:' + Math.min(100, Math.round(100 * s.taken / s.limit)) + '%"></i></span>' +
      '<p class="gn-as-words' + (over ? ' over' : '') + '">' + (over ? ctx.icon('alert') : '') + ctx.esc(s.words) + '</p><p class="gn-quiet">' + parts.join(' · ') + '</p></div>' +
      '<div class="gn-as-side">' + (first ? '<p><strong>First in line:</strong> ' + firstWords(ctx, first) + '.</p>' + (b.may.add && s.free ? btn(ctx, 'offer', 'Offer the spot' + hidden(ctx, 'to ' + first.first), first.id, 'big primary') : '')
        : '<p class="gn-quiet">Nobody is on the waitlist.</p>') + leavingHtml(ctx, s) + '<div class="gn-as-links">' + (s.waiting ? btn(ctx, 'show', showLine ? 'Hide the waitlist' : 'See the waitlist (' + s.waiting + ')', '', 'textbtn', { 'aria-expanded': showLine ? 'true' : 'false' }) : '') + (b.may.settings ? btn(ctx, 'settings', 'Settings', '', 'textbtn') : '') + '</div></div></section>';
  }
  function leavingHtml(ctx, s) {
    return (s.leaving || []).map(function (one) {
      return '<p class="gn-as-leaving"><strong>' + ctx.esc(one.first) + '’s last day is ' + kit().dayText(one.lastDay, LONG) + '.</strong> The spot is free from ' + kit().dayText(dayAfter(one.lastDay), DAY) + '.</p>';
    }).join('');
  }
  function contact(ctx, p) { return p ? '<span class="gn-quiet">' + [p.name, p.phone, p.email].filter(Boolean).map(ctx.esc).join(' · ') + '</span>' : ''; }

  /** The family agreed to a first payment, and it only happens once somebody presses Finish. */
  function soonHtml(ctx, j) {
    if (!j.firstBillOn || j.firstBillOn > dayAfter(ctx.today)) return '';
    return '<span class="gn-tag warn">' + ctx.icon('alert') + (j.firstBillOn < ctx.today ? 'The first payment on ' + kit().dayText(j.firstBillOn, DAY) + ' was missed. Finish it today' : 'The first payment is ' + (j.firstBillOn === ctx.today ? 'today' : 'tomorrow') + '. Finish it now') + '</span>';
  }
  var AGAIN = { parent: 'parent', email: 'email', phone: 'phone', wantsOn: 'first day', note: 'note', school: 'school', grade: 'grade' };
  /** Typed on the website later, about a child who is in line. Nobody knows who typed it, so staff ask. */
  function againHtml(ctx, row) {
    return (row.askedAgain || []).map(function (one) {
      var what = Object.keys(AGAIN).filter(function (key) { return one.changed && one.changed[key]; }).map(function (key) { return AGAIN[key] + ' ' + (key === 'wantsOn' ? kit().dayText(one.changed[key], DAY) : ctx.esc(one.changed[key])); });
      return '<span class="gn-as-again"><strong>' + (one.join ? 'Somebody tried to sign up this child on the website ' : 'Asked again on the website ') + kit().dayText(kit().dayOf(one.at), DAY) + '.</strong>' + (what.length ? ' They typed another ' + what.join(', ') + '.' : '') + ' Nothing was changed. Ask the family.</span>';
    }).join('');
  }

  function rowHtml(ctx, row) {
    var k = kit(), desk = may(ctx).add, words = '', main = '', o = row.offer, j = row.joined;
    if (row.state === 'joined') {
      words = '<span class="gn-tag ok">Signed up online</span><span>Starts ' + k.dayText(j.startsOn, DAY) + (j.weeklyCents != null ? ' · ' + dollars(ctx, j.weeklyCents) + ' a week' : '') + (j.card ? ' · ' + ctx.esc(j.card) : '') + '</span>' + soonHtml(ctx, j);
      main = desk ? btn(ctx, 'finish', 'Finish' + hidden(ctx, name(row)), row.id, 'gn-in out') : '';
    } else if (row.state === 'ran_out') {
      words = '<span class="gn-tag warn">The offer ran out</span><span>It ended ' + when(o.until) + '.' + (desk ? ' Offer it again, or offer it to the next family.' : '') + '</span>';
      main = desk ? btn(ctx, 'offer', 'Offer it again' + hidden(ctx, 'to ' + name(row)), row.id, 'gn-in') : '';
    } else if (row.state === 'offered') {
      words = '<span class="gn-tag">Spot offered</span><span>Held until ' + when(o.until) + (o.by ? ' · by ' + ctx.esc(o.by) : '') + '</span>';
      main = desk ? btn(ctx, 'words', 'Get the link' + hidden(ctx, 'for ' + name(row)), row.id, 'gn-in') : '';
    } else if (row.state === 'joining') {
      words = '<span class="gn-tag">Signing up now</span><span>The family is on the website. Wait a few minutes.</span>';
    } else {
      words = '<span>' + (row.wantsOn ? 'Wants to start ' + k.dayText(row.wantsOn, DAY) : 'No first day given') + ' · asked ' + k.dayText(k.dayOf(row.askedAt)) + '</span>';
      main = desk ? btn(ctx, 'offer', 'Offer the spot' + hidden(ctx, 'to ' + name(row)), row.id, 'gn-in') : '';
    }
    return '<li class="gn-as-row ' + row.state + '">' + (row.place ? '<strong class="gn-as-place"><span class="gn-sr">Place in line </span>' + row.place + '</strong>' : '') +
      '<div class="gn-row-words"><strong class="gn-name">' + ctx.esc(aged(row)) + '</strong><span class="gn-quiet">' + [row.grade, row.school].filter(Boolean).map(ctx.esc).join(' · ') + '</span>' + words + contact(ctx, row.parent) +
      (row.alreadyIn ? '<span class="gn-tag warn">In After School already</span>' : '') + (row.note ? '<span class="gn-note">Note: ' + ctx.esc(row.note) + '</span>' : '') + againHtml(ctx, row) + '</div>' +
      (desk && row.state !== 'joining' ? '<div class="gn-as-acts">' + main + btn(ctx, 'one', 'More' + hidden(ctx, 'for ' + name(row)), row.id, 'textbtn') + '</div>' : '') + '</li>';
  }
  function lineHtml(ctx) {
    var k = kit(), answer = line(ctx);
    if (answer.state === 'error') return '<section class="gn-card"><h2>Waitlist</h2>' + k.errorHtml(ctx, answer.message, 'ak-s-retry') + '</section>';
    if (!answer.body && !showLine) return '';
    if (!answer.body) return '<section class="gn-card"><h2>Waitlist</h2><p class="quiet" role="status">Loading the waitlist.</p></section>';
    var rows = answer.body.rows, waiting = rows.filter(function (row) { return row.state === 'waiting'; }), other = rows.filter(function (row) { return row.state !== 'waiting'; });
    if (!rows.length) return '';
    return (other.length ? '<section class="gn-card"><h2>Offers and new sign-ups</h2><ul class="gn-rows">' + other.map(function (row) { return rowHtml(ctx, row); }).join('') + '</ul></section>' : '') +
      (waiting.length && showLine ? '<section class="gn-card"><div class="gn-card-head"><h2>Waitlist</h2><span class="gn-quiet">' + k.plural(waiting.length, 'family', 'families') + ', first come first</span></div><ul class="gn-rows">' + waiting.map(function (row) { return rowHtml(ctx, row); }).join('') + '</ul></section>' : '');
  }
  /** Above the list of children. While spots are off only an owner sees something: where to turn it on. */
  function topHtml(ctx) {
    var b = body(ctx);
    if (!b) return '';
    if (!b.spots) return b.may.switches ? '<section class="gn-card gn-as-off"><div><strong>Spots and the waitlist are off.</strong><p class="gn-quiet">Turn them on to see how many spots are filled and to add students here.</p></div>' + btn(ctx, 'settings', 'Settings', '', 'big') + '</section>' : '';
    return (note ? '<div class="gn-rule back gn-as-note" role="status" id="as-note" tabindex="-1"><strong>' + ctx.esc(note.words) + '</strong>' + (note.back ? '' : note.first ? 'First in line: ' + firstWords(ctx, note.first) + '. ' + btn(ctx, 'offer', 'Offer the spot', note.first.id, 'textbtn') : 'Nobody is on the waitlist.') + '</div>' : '') + cardHtml(ctx) + lineHtml(ctx);
  }
  function leaveButton(ctx, kid) {
    var b = body(ctx);
    return b && b.spots && b.may.add && kid.memberId ? btn(ctx, 'leave', 'Leaving' + hidden(ctx, name(kid)), kid.memberId, 'textbtn') : '';
  }
  /** What needs a look on Today. */
  function lookRows(after) {
    var s = after && after.spots;
    if (!s) return [];
    var rows = [], k = kit();
    if (s.toFinish) rows.push([k.plural(s.toFinish, 'After School sign-up') + ' to finish', s.finishNow ? 'The first payment is tomorrow or earlier. Finish it now, or it is missed.' : 'The family joined online. Check it and press Finish.']);
    if (s.ranOut) rows.push([s.ranOut === 1 ? 'An After School offer ran out' : s.ranOut + ' After School offers ran out', 'Offer it again, or offer it to the next family.']);
    if (s.free && s.waiting) rows.push([k.plural(s.free, 'After School spot is', 'After School spots are') + ' open', k.plural(s.waiting, 'family is', 'families are') + ' on the waitlist.']);
    if (s.taken > s.limit) rows.push(['After School has ' + s.taken + ' of ' + s.limit + ' spots filled', 'Nobody is removed. Sign-up is closed.']);
    return rows;
  }

  /* ---- the forms ---- */
  function open(ctx, kind, values, more) {
    var from = root.document && root.document.activeElement;
    opener = (from && from.id) || '';
    sheet = Object.assign({ kind: kind, v: values, was: JSON.stringify(values), busy: false, bad: '', key: '', keyFor: '' }, more || {});
    note = null;
    ctx.side.focusOn('gk-title');
    ctx.render();
  }
  function close(ctx) { if (opener) ctx.side.focusOn(opener); sheet = null; opener = ''; }
  function dirty() { return !!sheet && !sheet.done && JSON.stringify(sheet.v) !== sheet.was; }

  function box(ctx, id, label, value, attrs) { return kit().field(ctx, 'sp_' + id, label, value == null ? '' : value, attrs); }
  function date(ctx, id, label, value, more) { return box(ctx, id, label, value, ' type="date"' + (more || '')); }
  function tick(id, label, checked) { return '<label class="gn-tick"><input type="checkbox" id="gk-f-sp_' + id + '"' + (checked ? ' checked' : '') + '><span>' + label + '</span></label>'; }
  function wrong(ctx) { return sheet.bad ? '<p class="gn-wrong box" role="alert" id="as-bad" tabindex="-1">' + ctx.icon('alert') + '<span>' + ctx.esc(sheet.bad) + '</span></p>' : ''; }
  function foot(ctx, act, label, more) {
    if (sheet.leave) return kit().leaveHtml(ctx, 'ak-s-leave-form');
    return '<div class="gn-foot">' + kit().button(ctx, 'ak-s-close', 'Close', { disabled: sheet.busy }, 'big') + kit().button(ctx, 'ak-s-' + act, sheet.busy ? 'Saving' : label, Object.assign({ id: 'as-go', disabled: sheet.busy }, more || {}), 'big primary') + '</div>';
  }
  function childBoxes(ctx, v) {
    return '<section class="gn-part"><h3>Child</h3><div class="gn-two">' + box(ctx, 'first', 'First name', v.first, ' maxlength="40"') + box(ctx, 'last', 'Last name', v.last, ' maxlength="40"') + '</div><div class="gn-three gn-as-three">' +
      date(ctx, 'birthDate', 'Birth date', v.birthDate, ' max="' + ctx.today + '"') + box(ctx, 'school', 'School', v.school, ' maxlength="80"') + box(ctx, 'grade', 'Grade', v.grade, ' maxlength="40"') + '</div></section>';
  }
  function parentBoxes(ctx, v) {
    return '<section class="gn-part"><h3>Parent</h3>' + box(ctx, 'pName', 'First and last name', v.pName, ' maxlength="80"') + '<div class="gn-two">' + box(ctx, 'pEmail', 'Email', v.pEmail, ' type="email" maxlength="120"') + box(ctx, 'pPhone', 'Phone', v.pPhone, ' type="tel" maxlength="30"') + '</div></section>';
  }
  function facts(rows) { return '<dl class="gn-facts">' + rows.filter(function (row) { return row && row[1]; }).map(function (row) { return '<dt>' + row[0] + '</dt><dd>' + row[1] + '</dd>'; }).join('') + '</dl>'; }

  /* Add a student, and Finish: the same form. */
  function asked() {
    var v = sheet.v;
    return Object.assign({ child: { first: v.first, last: v.last, birthDate: v.birthDate, school: v.school, grade: v.grade }, parent: { name: v.pName, email: v.pEmail, phone: v.pPhone }, startsOn: v.startsOn },
      v.billPick && v.billPick !== 'other' ? { firstBillOn: v.billPick } : {}, v.another ? { anotherChild: true } : {}, sheet.row ? { requestId: sheet.row.id } : {}, sheet.familyId ? { familyId: sheet.familyId } : {}, sheet.newFamily ? { newFamily: true } : {});
  }
  function another() { return sheet.other ? { weeklyCents: cents(sheet.v.weekly), signupCents: sheet.v.noFee ? 0 : sheet.v.feeAgain ? sheet.quote.usualSignupCents : sheet.quote.signupCents, priceReason: sheet.v.priceReason } : {}; }
  function feeWords(ctx, fee) { return fee ? ' plus the ' + ctx.money(fee) + ' card fee' : ''; }
  function firstPayment(ctx, on, weekly, signup, fee, late) {
    late = late || 0;
    var parts = ['the first week (' + dollars(ctx, weekly) + ')'].concat(late ? [kit().plural(late, 'missed week') + ' (' + dollars(ctx, weekly * late) + ')'] : [], signup ? ['the one-time signup fee (' + dollars(ctx, signup) + ')'] : []);
    return kit().dayText(on, LONG) + ': <strong>' + dollars(ctx, weekly * (1 + late) + signup) + '</strong>' + (fee == null || late ? ' plus the card fee' : feeWords(ctx, fee)) + '.' + (parts.length > 1 ? ' That is ' + parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] + '.' : '') + (signup ? '' : ' No signup fee.');
  }
  /** The day the first payment is on, as chosen now. */
  function billDay() { var v = sheet.v; return v.billPick === 'other' ? v.firstBillOn : v.billPick || (sheet.quote && sheet.quote.firstBillOn) || ''; }
  /** The front desk has two days to choose from. An owner or a manager can write another one, with a reason. */
  function billHtml(ctx, q) {
    var v = sheet.v, day = billDay(), days = q.firstBillChoices || [q.firstBillOn];
    return '<label for="gk-f-sp_billPick">First payment on<select id="gk-f-sp_billPick">' + days.map(function (one) { return '<option value="' + one + '"' + (v.billPick !== 'other' && one === day ? ' selected' : '') + '>' + kit().dayText(one, LONG) + '</option>'; }).join('') +
      (may(ctx).price ? '<option value="other"' + (v.billPick === 'other' ? ' selected' : '') + '>Another Tuesday</option>' : '') + '</select></label>' + (v.billPick === 'other' ? '<div class="gn-two">' + date(ctx, 'firstBillOn', 'Which Tuesday', v.firstBillOn) + box(ctx, 'billReason', 'Why this day', v.billReason, ' maxlength="200"') + '</div>' : '');
  }
  function missedHtml(ctx, q) {
    var list = q.missed || [], weekly = sheet.other ? cents(sheet.v.weekly) : q.weeklyCents;
    if (!list.length) return '';
    return '<div class="gn-rule ask"><strong>The payment of ' + list.map(function (on) { return kit().dayText(on); }).join(', ') + ' was missed.</strong>The family agreed to it online, and nobody pressed Finish in time.' +
      tick('addMissed', 'Add ' + (list.length === 1 ? 'this week' : 'these ' + list.length + ' weeks') + (weekly ? ' (' + dollars(ctx, weekly * list.length) + ')' : '') + ' to the first payment. Tell the family first', sheet.v.addMissed) + '</div>';
  }
  function aheadHtml(ctx, q) {
    return q.askedBefore ? '<div class="gn-rule ask"><strong>' + kit().plural(q.askedBefore, 'family', 'families') + ' asked before ' + ctx.esc(sheet.v.first) + '.</strong>The first family in line comes first.' + box(ctx, 'lineReason', 'Why ' + ctx.esc(sheet.v.first) + ' goes first', sheet.v.lineReason, ' maxlength="200"') + '</div>' : '';
  }
  function sameHtml(ctx) {
    return sheet.same ? '<div class="gn-rule ask"><strong>' + ctx.esc(sheet.same) + '</strong>Check the birth date. If it is the same child, close this.' + tick('another', 'This is another child', sheet.v.another) + '</div>' : '';
  }

  /** What the family typed online, next to what is on file. Every answer and who signed. */
  function toldHtml(ctx, q) {
    var t = q.told, on = t && t.onFile, none = '<span class="gn-quiet">Nothing</span>';
    if (!t) return '';
    var who = function (list) { return (list || []).map(function (one) { return ctx.esc([one.name, one.relation ? '(' + one.relation + ')' : ''].filter(Boolean).join(' ')) + (one.phone ? ' <span class="gn-as-tel">' + ctx.esc(one.phone) + '</span>' : '') + (one.barred ? ' <span class="gn-tag bad">May NOT pick up</span>' : ''); }).join('<br>') || none; };
    var not = function (list) { return (list || []).map(function (one) { return ctx.esc(one.name + (one.note ? ': ' + one.note : '')); }).join('<br>') || none; };
    var sick = function (list, clear) { return list.length ? ctx.esc(list.join('. ')) : clear ? 'No allergies' : none; };
    var rows = [
      ['Signed the waiver', ctx.esc(t.signer || '') + (t.signerBarred ? ' <span class="gn-tag bad">May NOT pick up</span>' : '') + (on && !t.signerOnFile ? ' <span class="gn-tag warn">Not a parent on file</span>' : ''), on ? 'Parents: ' + who(on.parents) : ''],
      ['Allergies and medical', sick(t.allergies ? [t.allergies] : [], t.noAllergies), on ? sick(on.allergies, on.noAllergies) : ''], ['Can pick up', who(t.pickup), on ? who(on.pickup) : ''], ['May NOT pick up', not(t.mayNot), on ? not(on.mayNot) : ''], ['Emergency contact', who(t.emergency ? [t.emergency] : []), on ? who(on.emergency) : ''],
    ];
    return '<section class="gn-part gn-as-told"><h3>What the family typed online</h3>' + (t.waits ? '<p class="gn-rule ask"><strong>This family is on file already.</strong>Anybody can type a child’s name online. A new allergy counts at once. The rest does not count until you call a parent who is on file and press Confirm next to ' + ctx.esc(sheet.v.first) + ' in the list.</p>' : '') +
      '<table class="gn-as-both"><thead><tr><th scope="col"><span class="gn-sr">What</span></th><th scope="col">Typed online</th>' + (on ? '<th scope="col">On file now</th>' : '') + '</tr></thead><tbody>' + rows.map(function (row) {
        return '<tr><th scope="row">' + row[0] + '</th><td data-head="Typed online">' + row[1] + '</td>' + (on ? '<td data-head="On file now">' + row[2] + '</td>' : '') + '</tr>';
      }).join('') + '</tbody></table></section>';
  }
  function choicesHtml(ctx) {
    return '<div class="gn-check" role="group" aria-labelledby="as-which"><strong id="as-which">Which family is this?</strong><p class="gn-quiet">The email or phone number is on file already.</p>' + sheet.choices.map(function (one, at) {
      return '<button type="button" class="gn-in gn-as-choice" id="ak-s-family-' + at + '" data-act="ak-s-family" data-id="' + ctx.esc(one.familyId) + '"><strong>' + ctx.esc(one.name) + '</strong><span>' + ctx.esc(one.hint || '') + '</span></button>';
    }).join('') + kit().button(ctx, 'ak-s-family', 'None of these. It is a new family', { id: 'ak-s-family-new' }, 'textbtn') + '</div>';
  }
  function quoteHtml(ctx) {
    var q = sheet.quote, v = sheet.v;
    var family = q.family.state === 'new' ? 'New family' : q.family.name + ' is on file';
    var html = '<section class="gn-part gn-as-price" aria-live="polite"><h3>Price</h3>' + (q.alreadyIn ? '<p class="gn-wrong box">' + ctx.icon('alert') + '<span>' + ctx.esc(v.first) + ' is in After School already.</span></p>' : '') + facts([
      ['Every Tuesday', ctx.esc(q.words) + (q.weeklyFeeCents ? ' The card fee is ' + ctx.money(q.weeklyFeeCents) + ' more.' : '')],
      ['First payment', sheet.other ? 'Follows the price you type. The card fee is added.' : billDay() ? firstPayment(ctx, billDay(), q.weeklyCents, q.signupCents, q.cardFeeCents, v.addMissed ? (q.missed || []).length : 0) : 'Choose the day.'], ['Signup fee', ctx.esc(q.signupWords || '')], ['Last payment', kit().dayText(q.lastBillOn, LONG)],
      ['Family', ctx.esc(family)], ['Card', ctx.esc(q.card.words)], ['Spot', ctx.esc(q.spot.words)], ['Also in', ctx.esc(q.also || '')], ['Before this', ctx.esc(q.earlier || '')],
    ]) + (q.noSchool ? '<p class="gn-wrong box">' + ctx.icon('alert') + '<span>' + ctx.esc(q.noSchool) + ' Check the first day.</span></p>' : '') + billHtml(ctx, q) + missedHtml(ctx, q) + aheadHtml(ctx, q);
    if (may(ctx).price) html += sheet.other ? '<div class="gn-two">' + box(ctx, 'weekly', 'Price for each week', v.weekly, ' inputmode="decimal" maxlength="9"') + box(ctx, 'priceReason', 'Why this price', v.priceReason, ' maxlength="200"') + '</div>' + (q.signupCents ? tick('noFee', 'No signup fee', v.noFee) : q.usualSignupCents ? tick('feeAgain', 'Charge the ' + dollars(ctx, q.usualSignupCents) + ' signup fee again', v.feeAgain) : '') + kit().button(ctx, 'ak-s-other', 'Use the usual price', { id: 'ak-s-other' }, 'textbtn')
      : kit().button(ctx, 'ak-s-other', 'Use another price', { id: 'ak-s-other' }, 'textbtn');
    return html + '</section>';
  }
  function addBody(ctx) {
    var v = sheet.v, row = sheet.row, j = row && row.joined;
    if (sheet.done) {
      var d = sheet.done;
      return '<p class="gn-rule back"><strong>' + ctx.esc(v.first) + ' is in After School from ' + kit().dayText(d.startsOn, LONG) + '.</strong>The last day is ' + kit().dayText(d.lastDay, LONG) + '.</p>' + facts([
        ['Every Tuesday', dollars(ctx, d.weeklyCents) + ' plus the card fee'], ['First payment', firstPayment(ctx, d.firstBillOn, d.weeklyCents, d.signupCents, null, Math.max(0, Math.round((d.firstPaymentCents - d.signupCents) / d.weeklyCents) - 1) || 0)], ['Card', ctx.esc(d.card.words)], ['Spots', d.spots.taken + ' of ' + d.spots.limit + ' filled'],
      ]) + (d.waits ? '<p class="gn-rule ask"><strong>Not everything counts yet.</strong>Call a parent on file about what was typed online, and press Confirm next to ' + ctx.esc(v.first) + ' in the list.</p>' : '') + '<div class="gn-foot">' + kit().button(ctx, 'ak-s-close', 'Close', {}, 'big') + kit().button(ctx, 'ak-s-student', d.card.onFile ? 'Open ' + ctx.esc(v.first) + '’s page' : 'Open the page to add a card', { 'data-id': d.memberId }, 'big primary') + '</div>';
    }
    var html = wrong(ctx) + (j ? '<p class="gn-rule"><strong>' + ctx.esc(row.first) + ' signed up on the website ' + when(j.at) + '.</strong>The family agreed to ' + dollars(ctx, j.weeklyCents) + ' a week' + (j.signupCents ? ' and the ' + dollars(ctx, j.signupCents) + ' signup fee' : '') + ', from ' + kit().dayText(j.firstBillOn, DAY) + '. ' +
      (row.saysLvlup || row.saysSibling ? 'They said: ' + saysWords(row) + '. ' : '') + 'Nothing was charged.</p>' : '') + childBoxes(ctx, v) + parentBoxes(ctx, v) +
      '<section class="gn-part">' + date(ctx, 'startsOn', 'First day in After School', v.startsOn) + '</section>' + sameHtml(ctx) + (sheet.choices ? choicesHtml(ctx) : '') + (sheet.quote ? toldHtml(ctx, sheet.quote) + quoteHtml(ctx) : '') +
      (sheet.more ? '<div class="gn-rule ask" role="alert"><strong>This is ' + (sheet.more.sooner ? 'earlier' : 'more') + ' than the family agreed to.</strong>They agreed to ' + dollars(ctx, sheet.more.weeklyCents) + ' a week and ' + dollars(ctx, sheet.more.signupCents) + ' to sign up' + (sheet.more.firstBillOn ? ', from ' + kit().dayText(sheet.more.firstBillOn, DAY) : '') + '. Ask them first.' + tick('yes', 'The family said yes to this', v.yes) + '</div>' : '');
    return html + (sheet.quote && !sheet.choices ? foot(ctx, 'save', (j ? 'Finish and add ' : 'Add ') + (ctx.esc(v.first) || 'the student'), { disabled: sheet.busy || sheet.quote.alreadyIn || !!(sheet.same && !v.another) }) : foot(ctx, 'quote', 'See the price'));
  }
  function saysWords(row) { return [row.saysLvlup ? 'LVLUP member' : '', row.saysSibling ? 'a brother or sister in After School' : ''].filter(Boolean).join(', '); }

  /* The waitlist: a new line, or a change. */
  function lineBody(ctx) {
    var v = sheet.v;
    if (sheet.done) return '<p class="gn-rule back"><strong>' + ctx.esc(sheet.done.first) + ' is on the waitlist.</strong>' + (sheet.done.place ? 'Place ' + sheet.done.place + ' in line. ' : '') + mailWords(sheet.done.emailed) + '</p><div class="gn-foot">' + kit().button(ctx, 'ak-s-close', 'Close', {}, 'big primary') + '</div>';
    return wrong(ctx) + childBoxes(ctx, v) + parentBoxes(ctx, v) + '<section class="gn-part"><h3>What they want</h3>' + date(ctx, 'wantsOn', 'First day they want', v.wantsOn, ' min="' + ctx.today + '"') +
      tick('saysLvlup', 'The child is an LVLUP member', v.saysLvlup) + tick('saysSibling', 'A brother or sister is in After School', v.saysSibling) + (sheet.row && (sheet.row.askedAgain || []).length ? '<div class="gn-rule ask">' + againHtml(ctx, sheet.row) + '<span>Once you press Save, this is gone.</span></div>' : '') + '<label for="gk-f-sp_note">Note for staff<textarea id="gk-f-sp_note" rows="2" maxlength="500">' + ctx.esc(v.note) + '</textarea></label></section>' +
      foot(ctx, 'saveline', sheet.row ? 'Save' : 'Add to the waitlist');
  }
  function mailWords(state) { return { sent: 'An email went to the family.', off: 'Emails are off, so nobody was told. Tell the family.', no_email: 'There is no email on file. Tell the family.', not_sent: 'The email did not go out. Tell the family.' }[state] || ''; }

  function offerBody(ctx) {
    var row = sheet.row, v = sheet.v, d = sheet.done;
    if (d) return '<p class="gn-rule back"><strong>The spot is held for ' + ctx.esc(row.first) + ' until ' + when(d.until) + '.</strong>' + ctx.esc(sheet.sent == null ? '' : { sent: 'The email with the link went to ' + ((row.parent || {}).email || 'the family') + '. ', off: 'Emails are off. Send the family these words yourself. ', no_email: 'There is no email on file. Send the family these words yourself. ', not_sent: 'The email did not go out. Send the family these words yourself. ' }[sheet.sent] || '') + 'The price in the link is ' + dollars(ctx, d.weeklyCents) + ' a week.</p>' +
      '<label for="as-words">Words with the private link<textarea id="as-words" rows="5" readonly>' + ctx.esc(d.copyWords) + '</textarea></label><p class="gn-quiet">Send it only to this family. The link shows what they told us.</p><div class="gn-foot">' + kit().button(ctx, 'ak-s-close', 'Close', {}, 'big') + kit().button(ctx, 'ak-s-copy', 'Copy the words', { id: 'as-go' }, 'big primary') + '</div>';
    var late = row.state === 'waiting' && row.place > 1;
    return wrong(ctx) + '<p class="gn-rule">The family gets a private link to sign up. The spot is held for them. Nothing is charged.</p>' + facts([['Child', ctx.esc(aged(row))], ['Wants to start', row.wantsOn ? kit().dayText(row.wantsOn, LONG) : ''], ['They said', ctx.esc(saysWords(row))], ['Parent', row.parent ? [row.parent.name, row.parent.phone, row.parent.email].filter(Boolean).map(ctx.esc).join('<br>') : '']]) +
      date(ctx, 'startsOn', 'First day in After School', v.startsOn, ' min="' + ctx.today + '"') + (late ? '<p class="gn-asked">' + kit().plural(row.place - 1, 'family', 'families') + ' asked before ' + ctx.esc(row.first) + '.</p>' + box(ctx, 'reason', 'Why ' + ctx.esc(row.first) + ' goes first', v.reason, ' maxlength="200"') : '') + foot(ctx, 'saveoffer', 'Offer the spot');
  }

  function oneBody(ctx) {
    var row = sheet.row, o = row.offer;
    if (sheet.ask) return wrong(ctx) + '<p class="gn-rule ask"><strong>Take ' + ctx.esc(name(row)) + ' off the list?</strong>' + (row.state === 'joined' ? 'The family signed up online. Their saved card is not used and nothing is charged. ' : o ? 'Their private link stops working. ' : '') + 'Nobody is told. The place in line is lost.</p>' + box(ctx, 'why', 'Why (you can leave this empty)', sheet.v.why, ' maxlength="200"') +
      '<div class="gn-foot">' + kit().button(ctx, 'ak-s-keep', 'Keep on the list', { disabled: sheet.busy }, 'big') + kit().button(ctx, 'ak-s-remove', sheet.busy ? 'Saving' : 'Take off the list', { id: 'as-go', disabled: sheet.busy }, 'big primary') + '</div>';
    return wrong(ctx) + facts([['Birth date', row.birthDate ? kit().dayText(row.birthDate, { month: 'long', day: 'numeric', year: 'numeric' }) : ''], ['School', [row.grade, row.school].filter(Boolean).map(ctx.esc).join(' · ')], ['Wants to start', row.wantsOn ? kit().dayText(row.wantsOn, LONG) : 'Not said'], ['They said', ctx.esc(saysWords(row))],
      ['Parent', row.parent ? [row.parent.name, row.parent.phone, row.parent.email].filter(Boolean).map(ctx.esc).join('<br>') : ''], ['Asked', when(row.askedAt) + (row.source === 'website' ? ', on the website' : ', written down by staff')], ['Note', ctx.esc(row.note)], o ? ['Offer', (row.state === 'ran_out' ? 'Ran out ' : 'Held until ') + when(o.until) + '. First day ' + kit().dayText(o.startsOn, DAY) + '.'] : null]) +
      '<div class="gn-as-more">' + (row.state !== 'joined' ? btn(ctx, 'change', 'Change', row.id, 'big') : '') + (o ? kit().button(ctx, 'ak-s-back', 'Take back the offer', { disabled: sheet.busy }, 'big') : '') + (row.state !== 'joined' && may(ctx).add ? btn(ctx, 'fromline', 'Add as a student here', row.id, 'big') : '') + kit().button(ctx, 'ak-s-ask', 'Take off the list', {}, 'big') + '</div>' +
      againHtml(ctx, row) + (o ? '<p class="gn-quiet">Taking back an offer stops the link. ' + ctx.esc(row.first) + ' keeps the same place in line.</p>' : '') + '<div class="gn-foot">' + kit().button(ctx, 'ak-s-close', 'Close', {}, 'big') + '</div>';
  }

  function leaveBody(ctx) {
    var c = sheet.back;
    return wrong(ctx) + '<p class="gn-rule">Weekly payments stop after the last day. The spot is free from the next day. Nothing is refunded by itself.</p>' + date(ctx, 'lastDay', 'Last day in After School', sheet.v.lastDay) + box(ctx, 'reason', 'Why they are leaving', sheet.v.reason, ' maxlength="200"') +
      (c ? '<div class="gn-rule ask" role="alert"><strong>' + ctx.esc(c.first) + ' is set to come back on ' + kit().dayText(c.on, LONG) + '.</strong><label for="gk-f-sp_comesBack">Does ' + ctx.esc(c.first) + ' still come back?<select id="gk-f-sp_comesBack"><option value="">Choose</option><option value="yes"' + (sheet.v.comesBack === 'yes' ? ' selected' : '') + '>Yes, keep that</option><option value="no"' + (sheet.v.comesBack === 'no' ? ' selected' : '') + '>No, take that off too</option></select></label></div>' : '') + foot(ctx, 'saveleave', 'Save the last day');
  }

  var SWITCHES = [['staff', 'Spots and the waitlist for staff', 'The count, Add a student, and the waitlist on this page.'], ['wait', 'Waitlist on the website', 'Families can get in line on goninja.net.'], ['join', 'Sign-up on the website', 'Families can sign up online, and private links work.'], ['email', 'Emails to families', 'On the waitlist, a spot is open, and signed up.']];
  var NEEDS = { card_account: 'Go Ninja Waunakee cannot take cards online right now.', waiver: 'The Go Ninja waiver is not saved yet.' };
  function settingsBody(ctx) {
    var s = sheet.s, v = sheet.v, spots = (body(ctx) || {}).spots;
    var switches = may(ctx).switches ? '<section class="gn-part"><h3>On or off</h3><ul class="gn-rows gn-as-switches">' + SWITCHES.map(function (one) {
      var isOn = s.on[one[0]], locked = one[0] !== 'staff' && !s.on.staff;
      return '<li><div class="gn-row-words"><strong id="as-sw-' + one[0] + '">' + one[1] + '</strong><span class="gn-quiet">' + one[2] + (locked ? ' Turn on the first one before this.' : '') + (one[0] === 'join' && !isOn && s.joinNeeds.length ? ' Not ready: ' + s.joinNeeds.map(function (need) { return NEEDS[need]; }).join(' ') : '') +
        (one[0] === 'join' && isOn && spots && spots.offers ? ' ' + kit().plural(spots.offers, 'family has', 'families have') + ' a private link that stops when you turn this off.' : '') + '</span></div>' +
        '<button type="button" role="switch" class="gn-switch' + (isOn ? ' on' : '') + '" id="ak-s-switch-' + one[0] + '" data-act="ak-s-switch" data-id="' + one[0] + '" aria-checked="' + isOn + '" aria-labelledby="as-sw-' + one[0] + '"' + (locked || sheet.busy ? ' disabled' : '') + '><i aria-hidden="true"></i><span>' + (isOn ? 'On' : 'Off') + '</span></button></li>';
    }).join('') + '</ul></section>' : '';
    return wrong(ctx) + (sheet.saved ? '<p class="gn-rule back" role="status"><strong>Saved.</strong></p>' : '') + switches + '<section class="gn-part"><h3>Spots and dates</h3><div class="gn-two">' + box(ctx, 'spots', 'How many children', v.spots, ' inputmode="numeric" maxlength="3"') + box(ctx, 'hours', 'Hours a spot is held', v.hours, ' inputmode="numeric" maxlength="3"') +
      date(ctx, 'lastDay', 'Last day of the school year', v.lastDay) + box(ctx, 'fee', 'One-time signup fee', v.fee, ' inputmode="decimal" maxlength="7"') + '</div><p class="gn-quiet">These are for new students. Nobody who is here now changes.</p></section>' +
      '<section class="gn-part"><h3>Weekly prices</h3>' + facts([['Usual price', dollars(ctx, s.weeklyCents)], ['LVLUP members', dollars(ctx, s.weeklyCents - s.lvlupOffCents)], ['Brother or sister', dollars(ctx, s.siblingOffCents) + ' less each week']]) + '</section>' + foot(ctx, 'savesettings', 'Save');
  }

  function dialog(ctx) {
    if (!sheet) return '';
    var row = sheet.row, title = { add: row ? row.joined ? 'Finish ' + ctx.esc(row.first) + '’s sign-up' : 'Add ' + ctx.esc(row.first) + ' to After School' : 'Add a student to After School', line: row ? 'Change ' + ctx.esc(row.first) + '’s line' : 'Add to the waitlist', offer: 'Offer the spot' + (row ? ' to ' + ctx.esc(row.first) : ''), one: row ? ctx.esc(aged(row)) : '', leave: ctx.esc(sheet.first || '') + ' is leaving After School', settings: 'After School settings' }[sheet.kind];
    if (sheet.done && sheet.kind === 'add') title = 'Added';
    var html = { add: addBody, line: lineBody, offer: offerBody, one: oneBody, leave: leaveBody, settings: settingsBody }[sheet.kind](ctx);
    return kit().sheetHtml(ctx, title, html, 'ak-s-close', ['add', 'line', 'settings'].indexOf(sheet.kind) >= 0);
  }

  /* ---- asking the server ---- */
  function took(ctx, spots) { var b = body(ctx); if (b && spots) b.spots = spots; kit().stale('after'); }
  /** One press at a time. The same press keeps its key, so trying again never adds a child twice. */
  function send(ctx, path, method, data, done, keyed) {
    var mine = sheet;
    if (!mine || mine.busy) return;
    if (keyed) {
      var same = JSON.stringify(data);
      if (mine.keyFor !== same) { mine.key = kit().newKey(); mine.keyFor = same; }
      data = Object.assign({ key: mine.key }, data);
    }
    mine.busy = true; mine.bad = ''; mine.saved = false; ctx.render();
    var over = function (res) {
      mine.busy = false;
      if (sheet !== mine) { kit().stale('after'); ctx.render(); return; }
      if (res && res.ok) done(res.body, mine);
      else {
        mine.bad = kit().silent(res) ? (method === 'GET' ? 'We could not reach the CRM. Try again.' : kit().UNSURE + ' Press the same button again. Nothing is saved twice.') : kit().said(res, 'This was not saved. Try again.');
        var b = (res && res.body) || {}, code = kit().codeOf(res);
        if (b.spots) took(ctx, b.spots);
        if (b.choices) { mine.choices = b.choices; mine.bad = ''; }
        if (b.quote) mine.quote = b.quote;
        if (b.sameName) mine.same = b.sameName;
        if (b.askedBefore && mine.quote) mine.quote.askedBefore = b.askedBefore;
        if (b.comesBack) { mine.back = b.comesBack; mine.bad = ''; }
        if (b.agreed) { mine.more = b.agreed; mine.bad = ''; }
        if (b.settings) { mine.s = b.settings; mine.v = settingValues(b.settings); mine.was = JSON.stringify(mine.v); }
        if (b.joinNeeds && mine.s) mine.s.joinNeeds = b.joinNeeds;
        if (code === 'changed' && mine.kind !== 'settings') kit().stale('after');
        if (code === 'changed' && b.row) mine.row = b.row;
        if (mine.bad) ctx.side.focusOn('as-bad');
      }
      ctx.render();
    };
    kit().send(ctx, path, { method: method, body: data }).then(over, function () { over(null); });
  }
  function price(ctx) {
    send(ctx, PATH + '/quote', 'POST', asked(), function (q, mine) {
      if (q.family.state === 'choose') { mine.choices = q.family.choices; mine.quote = null; return; }
      mine.choices = null; mine.quote = q; mine.same = q.sameName || mine.same || '';
      if (!mine.other) mine.v.weekly = String(q.weeklyCents / 100);
      ctx.side.focusOn('as-go');
    });
  }
  function save(ctx) {
    var q = sheet.quote, data = Object.assign(asked(), { firstBillOn: billDay(), weeklyCents: q.weeklyCents, signupCents: q.signupCents }, another()), v = sheet.v;
    var stop = function (words) { sheet.bad = words; ctx.side.focusOn('as-bad'); ctx.render(); };
    if (v.billPick === 'other') { if (!v.firstBillOn) return stop('Choose the Tuesday of the first payment.'); if (!String(v.billReason || '').trim()) return stop('Write why the first payment is on another day.'); data.billReason = v.billReason; }
    if (q.askedBefore) { if (!String(v.lineReason || '').trim()) return stop('Write why ' + v.first + ' goes first.'); data.lineReason = v.lineReason; }
    if (v.addMissed && (q.missed || []).length) data.addMissed = true;
    if (sheet.other && data.weeklyCents == null) { sheet.bad = 'Type the price for each week.'; ctx.render(); return; }
    if (sheet.other && !String(data.priceReason || '').trim()) { sheet.bad = 'Write why this price.'; ctx.render(); return; }
    if (sheet.v.yes) data.familySaidYes = true;
    if (sheet.row && sheet.row.joined) data.cardWords = q.card.words;
    send(ctx, PATH + '/students', 'POST', data, function (b, mine) { mine.done = b; took(ctx, b.spots); ctx.side.focusOn('gk-title'); }, true);
  }
  function lineData(v) { return { child: { first: v.first, last: v.last, birthDate: v.birthDate, school: v.school, grade: v.grade }, parent: { name: v.pName, email: v.pEmail, phone: v.pPhone }, wantsOn: v.wantsOn || null, note: v.note, saysLvlup: !!v.saysLvlup, saysSibling: !!v.saysSibling }; }
  function settingValues(s) { return { spots: String(s.spots), hours: String(s.offerHours), lastDay: s.lastDay, fee: String(s.signupFeeCents / 100) }; }
  function person(row) {
    var p = (row && row.parent) || {};
    return { first: row ? row.first : '', last: row ? row.last : '', birthDate: (row && row.birthDate) || '', school: (row && row.school) || '', grade: (row && row.grade) || '', pName: p.name || '', pEmail: p.email || '', pPhone: p.phone || '' };
  }
  function openAdd(ctx, row) {
    var j = row && row.joined;
    open(ctx, 'add', Object.assign(person(row), { startsOn: j ? j.startsOn : schoolDay(row && row.wantsOn > ctx.today ? row.wantsOn : dayAfter(ctx.today)), firstBillOn: '', billPick: '', billReason: '', lineReason: '', addMissed: false, another: false, weekly: '', priceReason: '', noFee: false, feeAgain: false, yes: false }), { row: row || null, same: '' });
  }
  function openOffer(ctx, row) { open(ctx, 'offer', { startsOn: schoolDay(row.wantsOn && row.wantsOn > ctx.today ? row.wantsOn : dayAfter(ctx.today)), reason: '' }, { row: row }); }
  function change(ctx, data, done) { send(ctx, PATH + '/' + encodeURIComponent(sheet.row.id), 'POST', Object.assign({ version: sheet.row.version }, data), done); }
  function copy(ctx) {
    var node = root.document.getElementById('as-words');
    if (!node) return;
    var byHand = function () { node.focus(); node.select(); ctx.toast('bad', 'Copying did not work here. The words are selected. Copy them yourself.'); };
    if (!root.navigator || !root.navigator.clipboard || !root.navigator.clipboard.writeText) { byHand(); return; }
    root.navigator.clipboard.writeText(node.value).then(function () { ctx.toast('ok', 'Copied. Send it to the family.'); }, byHand);
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('ak-s-') !== 0) return false;
    act = act.slice(5);
    var id = el.getAttribute('data-id') || '', row = id ? find(ctx, id) : null;
    if (act === 'retry') { kit().stale('after-line'); ctx.render(); return true; }
    if (act === 'show') { showLine = !showLine; ctx.render(); return true; }
    if (act === 'close') {
      if (sheet && sheet.busy) return true;
      if (dirty() && !sheet.leave) { sheet.leave = true; ctx.side.focusOn('ak-s-leave-form-no'); } else close(ctx);
      ctx.render(); return true;
    }
    if (act === 'leave-form') { if (el.getAttribute('data-yes')) close(ctx); else { sheet.leave = false; ctx.side.focusOn('gk-title'); } ctx.render(); return true; }
    if (sheet && sheet.busy) return true;
    if (act === 'add') openAdd(ctx, null);
    else if (act === 'finish' || act === 'fromline') { if (row) openAdd(ctx, row); }
    else if (act === 'line') open(ctx, 'line', Object.assign(person(null), { wantsOn: '', note: '', saysLvlup: false, saysSibling: false }));
    else if (act === 'change') { if (row) open(ctx, 'line', Object.assign(person(row), { wantsOn: row.wantsOn || '', note: row.note || '', saysLvlup: !!row.saysLvlup, saysSibling: !!row.saysSibling }), { row: row }); }
    else if (act === 'offer') { if (row) openOffer(ctx, row); else { kit().stale('after-line'); ctx.render(); } }
    else if (act === 'words') { if (row && row.offer) open(ctx, 'offer', {}, { row: row, done: row.offer, sent: null }); }
    else if (act === 'one') { if (row) open(ctx, 'one', { why: '' }, { row: row }); }
    else if (act === 'leave') open(ctx, 'leave', { lastDay: '', reason: '', comesBack: '' }, { memberId: id, first: (((body(ctx) || {}).kids || []).filter(function (kid) { return kid.memberId === id; })[0] || {}).first });
    else if (act === 'settings') { var s = (body(ctx) || {}).settings; if (s) open(ctx, 'settings', settingValues(s), { s: s }); }
    else if (act === 'student') { close(ctx); ctx.openMember(id); }
    else if (!sheet) return true;
    else if (act === 'quote') price(ctx);
    else if (act === 'save') save(ctx);
    else if (act === 'copy') copy(ctx);
    else if (act === 'other') { sheet.other = !sheet.other; sheet.v.noFee = false; sheet.v.feeAgain = false; sheet.v.weekly = String(sheet.quote.weeklyCents / 100); ctx.render(); }
    else if (act === 'family') { sheet.familyId = id; sheet.newFamily = !id; sheet.choices = null; price(ctx); }
    else if (act === 'saveline') {
      if (sheet.row) change(ctx, Object.assign({ action: 'change' }, lineData(sheet.v)), function (b) { took(ctx, b.spots); close(ctx); ctx.toast('ok', 'Saved.'); });
      else send(ctx, PATH + '/waitlist', 'POST', lineData(sheet.v), function (b, mine) { mine.done = { first: b.row.first, place: b.row.place, emailed: b.emailed }; took(ctx, b.spots); }, true);
    }
    else if (act === 'saveoffer') change(ctx, { action: 'offer', startsOn: sheet.v.startsOn, reason: sheet.v.reason }, function (b, mine) { mine.done = b.row.offer; mine.row = b.row; mine.sent = b.emailed; took(ctx, b.spots); ctx.side.focusOn('gk-title'); });
    else if (act === 'back') change(ctx, { action: 'take_back' }, function (b) { took(ctx, b.spots); close(ctx); ctx.toast('ok', 'The offer was taken back.'); });
    else if (act === 'ask' || act === 'keep') { sheet.ask = act === 'ask'; ctx.side.focusOn('gk-title'); ctx.render(); }
    else if (act === 'remove') change(ctx, { action: 'remove', why: sheet.v.why }, function (b) { took(ctx, b.spots); close(ctx); ctx.toast('ok', 'Taken off the list.'); });
    else if (act === 'saveleave') send(ctx, PATH + '/leave', 'POST', Object.assign({ memberId: sheet.memberId, lastDay: sheet.v.lastDay, reason: sheet.v.reason }, sheet.back && sheet.v.comesBack ? { comesBack: sheet.v.comesBack === 'yes' } : {}), function (b, mine) {
      note = { words: mine.first + '’s last day is ' + kit().dayText(b.lastDay, LONG) + '. ' + (b.backOn ? mine.first + ' is back on ' + kit().dayText(b.backOn, LONG) + '.' : 'The spot is free from ' + kit().dayText(b.freeFrom, LONG) + '.'), first: b.firstInLine, back: !!b.backOn };
      took(ctx, b.spots); opener = ''; close(ctx); ctx.side.focusOn('as-note', 'show');
    });
    else if (act === 'switch') { var turn = {}; turn[id] = !sheet.s.on[id]; put(ctx, { on: turn }); }
    else if (act === 'savesettings') {
      var v = sheet.v, fee = cents(v.fee);
      put(ctx, { spots: /^\d+$/.test(v.spots.trim()) ? Number(v.spots) : -1, offerHours: /^\d+$/.test(v.hours.trim()) ? Number(v.hours) : -1, lastDay: v.lastDay, signupFeeCents: fee == null ? -1 : fee }, true);
    }
    return true;
  }
  function put(ctx, data, all) {
    send(ctx, PATH, 'PUT', Object.assign({ version: sheet.s.version }, data), function (b, mine) {
      var typed = mine.v;
      mine.s = b.settings; mine.v = settingValues(b.settings); mine.was = JSON.stringify(mine.v); mine.saved = true;
      if (!all) mine.v = typed; // a switch does not throw away what is typed in the boxes
      var now = body(ctx);
      if (now) { now.settings = b.settings; now.spots = b.spots; }
      kit().stale('after');
    });
  }

  function onInput(target, ctx) {
    var id = String(target.id || '');
    if (id.indexOf('gk-f-sp_') !== 0 || !sheet || !sheet.v) return false;
    id = id.slice(8);
    if (!(id in sheet.v)) return false;
    sheet.v[id] = target.type === 'checkbox' ? target.checked : target.value;
    // Another last day can be before or after the day they come back, so that is asked again.
    if (sheet.kind === 'leave' && id === 'lastDay' && sheet.back) { sheet.back = null; sheet.v.comesBack = ''; ctx.render(); return true; }
    if (sheet.kind !== 'add') return true;
    // Another first day has other bill days. Another name or birth date is another child.
    if (id === 'startsOn') { sheet.v.billPick = ''; sheet.v.firstBillOn = ''; sheet.v.addMissed = false; }
    if (['first', 'last', 'birthDate'].indexOf(id) >= 0) { sheet.same = ''; sheet.v.another = false; }
    if (['billPick', 'addMissed'].indexOf(id) >= 0) { ctx.render(); return true; }
    // Something the price depends on changed: ask again before saving.
    if (['school', 'grade', 'weekly', 'priceReason', 'noFee', 'feeAgain', 'yes', 'firstBillOn', 'billReason', 'lineReason'].indexOf(id) < 0 && (sheet.quote || sheet.choices)) {
      sheet.quote = null; sheet.choices = null; sheet.more = null;
      if (id.charAt(0) === 'p') { sheet.familyId = ''; sheet.newFamily = false; }
      ctx.render();
    }
    return true;
  }

  root.CrmAfterSchoolSpots = {
    on: on, acts: acts, topHtml: topHtml, leaveButton: leaveButton, lookRows: lookRows, dialog: dialog, handle: handle, onInput: onInput, dirty: dirty,
    /** From the enroll window: the same form as Add a student. */
    openAdd: function (ctx) { openAdd(ctx, null); },
    reset: function () { sheet = null; opener = ''; note = null; showLine = false; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
