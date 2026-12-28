/* After School on the Go Ninja side: every child on the list, check in, picked up by whom.
 * After School is only in Waunakee. The list, the prices and the rights come from the server. */
(function (root) {
  var PLACE = 'goninjaW';
  var day = '';     // the day filter
  var show = '';    // '', 'todo' (not here yet), 'here', 'left'
  var more = {};    // on a phone: the rows that show everything
  var anyway = false; // a camp day has no After School. Somebody said that a child came anyway

  function kit() { return root.CrmGnKid; }

  /** Read once and kept a minute. Today uses the same answer. */
  function data(ctx) { return kit().ask(ctx, 'after|' + ctx.today, '/v1/goninja/after-school?locationId=' + PLACE, 'kids'); }
  function on(ctx) { return ((ctx.side.sides() || {}).afterSchool || []).indexOf(PLACE) >= 0 && ctx.locations.indexOf(PLACE) >= 0; }

  function how(ctx, body, kid) {
    return { program: 'after_school', memberId: kid.memberId, canCheckIn: body.canCheckIn === true && !kid.startsLater && (!body.camp || anyway || !!kid.visit), canPickUp: body.canCheckIn === true, changed: function (visit) { (find(ctx, kid.memberId) || kid).visit = visit; } };
  }
  function here(kid) { return !!kid.visit && !kid.visit.leftAt; }
  function left(kid) { return !!kid.visit && !!kid.visit.leftAt; }
  function counts(kids) {
    var now = kids.filter(function (kid) { return !kid.startsLater; });
    return { all: now.length, today: now.filter(function (kid) { return kid.comesToday || kid.visit; }).length, here: now.filter(here).length, left: now.filter(left).length };
  }

  /** Without the no-school days of this location every weekday looks like a school day, also in a school break. */
  function breaksHtml(ctx) {
    return ((ctx.side.sides() || {}).camps || []).indexOf(PLACE) >= 0 ? '' : '<p class="gn-quiet" role="note">The CRM does not know school breaks and no-school days yet. It counts every weekday as a school day.</p>';
  }

  function tuitionHtml(ctx, kid) {
    var t = kid.tuition;
    if (!t) return '';
    var shared = (t.sharedWith || []).length ? '<span class="gn-quiet">One bill with ' + ctx.esc(t.sharedWith.join(' and ')) + '</span>' : '';
    var words = t.weeklyCents != null ? ctx.money(t.weeklyCents) + ' a week' : 'Price not set yet';
    return (t.declined ? '<span class="gn-tag bad">' + ctx.icon('alert') + 'Card declined</span>' : '') + '<span class="gn-fact">' + words + '</span>' +
      '<span class="gn-quiet">' + (t.nextBillOn ? 'Next bill ' + kit().dayText(t.nextBillOn) : 'No next bill on file') + '</span>' + shared;
  }
  function childHtml(ctx, kid) {
    var k = kit();
    var name = ctx.esc(k.fullName(kid));
    return (kid.memberId ? '<button type="button" class="gn-name"' + k.foundId(kid) + ' data-act="ak-open" data-id="' + ctx.esc(kid.memberId) + '">' + name + '</button>' : '<strong class="gn-name">' + name + '</strong>') +
      '<span class="gn-quiet">' + (kid.age != null ? 'Age ' + ctx.esc(kid.age) : 'Age: ' + k.NOTHING) + '</span>' +
      (kid.startsLater ? '<span class="gn-tag">Starts ' + k.dayText(kid.startsOn) + '</span>' : '') +
      (kid.lastDay && Date.parse(kid.lastDay) - Date.parse(ctx.today) < 30 * 86400000 ? '<span class="gn-tag warn">Last day ' + k.dayText(kid.lastDay, { month: 'short', day: 'numeric', year: 'numeric' }) + (kid.backOn ? ', back ' + k.dayText(kid.backOn, { month: 'short', day: 'numeric' }) : '') + '</span>' : '') + k.noteHtml(ctx, kid);
  }
  /** Typed on the website about this child, and not confirmed. The same window as for camps. */
  function toldOf(kid) { return (kid.told || []).filter(function (one) { return !one.own; })[0] || null; }
  function editButton(ctx, kid, may) {
    return (toldOf(kid) && may.same && root.CrmGnBooking ? kit().button(ctx, 'ak-told', 'Confirm<span class="gn-sr"> what was typed online about ' + ctx.esc(kit().fullName(kid)) + '</span>', { id: 'ak-told-' + kid.memberId, 'data-id': kid.memberId }, 'gn-in') : '') + kit().sameButton(ctx, kid, may, kid.memberId) + kit().button(ctx, 'ak-edit', 'Edit<span class="gn-sr"> ' + ctx.esc(kit().fullName(kid)) + '</span>', { id: 'ak-edit-' + kid.memberId, 'data-id': kid.memberId }, 'textbtn') +
      (root.CrmAfterSchoolSpots ? root.CrmAfterSchoolSpots.leaveButton(ctx, kid) : '');
  }
  /** A phone shows allergies and pickup first. The rest opens with this. */
  function moreButton(ctx, kid) {
    return kit().button(ctx, 'ak-more', (more[kid.memberId] ? 'Less' : 'School, days' + (kid.tuition ? ', tuition' : '')) + '<span class="gn-sr"> for ' + ctx.esc(kit().fullName(kid)) + '</span>', { id: 'ak-more-' + kid.memberId, 'data-id': kid.memberId, 'aria-expanded': more[kid.memberId] ? 'true' : 'false' }, 'textbtn gn-extra-btn');
  }
  function cell(label, html, cls) { return '<td role="cell" class="' + (cls || '') + '"><span class="gn-th" aria-hidden="true">' + label + '</span><div>' + html + '</div></td>'; }

  function tableHtml(ctx, body, kids, money) {
    var k = kit();
    var heads = ['Child', 'School', 'Days', 'Who can pick up', 'Allergies and medical'].concat(money ? ['Tuition'] : [], ['Today']);
    return '<div class="gn-table-wrap"><table class="gn-table after" role="table"><thead role="rowgroup"><tr role="row">' + heads.map(function (head) { return '<th role="columnheader" scope="col">' + head + '</th>'; }).join('') + '</tr></thead><tbody role="rowgroup">' +
      kids.map(function (kid) {
        return '<tr role="row" class="' + (left(kid) ? 'gone' : '') + (more[kid.memberId] ? ' open' : '') + '"><td role="cell" class="who"><div>' + childHtml(ctx, kid) + '<span class="gn-acts">' + editButton(ctx, kid, body.may) + moreButton(ctx, kid) + '</span></div></td>' +
          cell('School', k.schoolHtml(ctx, kid), 'extra') + cell('Days', k.daysHtml(kid), 'extra') + cell('Who can pick up', k.pickupHtml(ctx, kid, true), 'wide') + cell('Allergies and medical', k.allergyHtml(ctx, kid, true), 'care') +
          (money ? cell('Tuition', tuitionHtml(ctx, kid), 'extra') : '') + '<td role="cell" class="act"><div>' + k.visitHtml(ctx, kid, how(ctx, body, kid)) + '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function seg(ctx, label, act, current, options) {
    return '<div class="gn-seg" role="group" aria-label="' + label + '">' + options.map(function (row) {
      var pressed = row[0] === current;
      return '<button type="button" id="' + act + '-' + (row[0] || 'all') + '" class="' + (pressed ? 'on' : '') + '" data-act="' + act + '" data-val="' + row[0] + '" aria-pressed="' + pressed + '">' + row[1] + '</button>';
    }).join('') + '</div>';
  }

  function page(ctx) {
    var k = kit();
    var title = '<div class="gn-head"><div><h1>After School</h1>';
    if (!on(ctx)) return title + '<p class="lede">After School is only in Waunakee.</p></div></div><div class="gn-empty"><p>You are looking at Verona.</p><button type="button" class="big primary" data-act="ak-go">Open Waunakee</button></div>';
    var row = data(ctx);
    var body = row.body;
    var desk = root.CrmAfterSchoolSpots, spots = desk && body ? desk.topHtml(ctx) : '';
    // With spots on, a student is added here, so nobody gets past the limit.
    var enroll = desk && desk.on(ctx) ? (body.may.add ? '<div class="gn-head-acts gn-as-head">' + desk.acts(ctx) + '</div>' : '') : ctx.mayEnroll ? '<div class="gn-head-acts"><button type="button" class="big primary" data-act="open-enroll">Enroll a child</button></div>' : '';
    if (row.state === 'error') return title + '<p class="lede">Waunakee</p></div></div>' + k.errorHtml(ctx, row.message, 'ak-retry');
    if (!body) return title + '<p class="lede" role="status">Waunakee. Loading the list.</p></div></div>' + '<div class="gn-wait" aria-hidden="true"><i></i><i></i><i></i></div>';
    var n = counts(body.kids);
    var head = title + '<p class="lede">Waunakee · ' + k.plural(n.all, 'kid') + ' · ' + n.here + ' here now · ' + n.left + ' picked up</p></div>' + enroll + '</div>' + (row.message ? '<p class="gn-old" role="status">' + ctx.esc(row.message) + '</p>' : '');
    head += spots;
    if (!body.kids.length) return head + '<div class="gn-empty"><p><strong>Nobody is in After School yet.</strong></p><p>A child shows here after a parent joins an After School membership in Waunakee.</p></div>';
    var hasDays = body.kids.some(function (kid) { return kid.days && kid.days.length; });
    if (!hasDays) day = '';
    var list = body.kids.filter(function (kid) {
      // No days on file is every school day.
      if (day && kid.days && kid.days.length && kid.days.indexOf(day) < 0) return false;
      if (show === 'todo') return !kid.visit && kid.comesToday && !kid.startsLater;
      return show === 'here' ? here(kid) : show === 'left' ? left(kid) : true;
    });
    // A child who is checked in or picked up stays on the same line, so a second press never lands on the next child.
    var stamp = [ctx.today, day, show].join('|');
    var idOf = function (kid) { return kid.memberId; };
    var isToday = function (kid) { return (kid.comesToday || kid.visit) && !kid.startsLater; };
    var rest = k.steady('rest', stamp, list.filter(function (kid) { return !isToday(kid); }), body.kids, idOf);
    var today = k.steady('today', stamp, list.filter(function (kid) { return isToday(kid) && rest.indexOf(kid) < 0; }), body.kids, idOf).filter(function (kid) { return rest.indexOf(kid) < 0; });
    var money = !!(body.may.money && body.kids.some(function (kid) { return kid.tuition; }));
    var camp = body.camp ? '<div class="gn-empty camp"><p><strong>No After School today.</strong> ' + ctx.esc(body.camp.name) + ' is today. Check those kids in on the camp list.</p>' + k.button(ctx, 'ak-camp', 'Open the camp list', { id: 'ak-camp', 'data-id': body.camp.id }, 'big primary') + (anyway || !body.canCheckIn ? '' : ' ' + k.button(ctx, 'ak-anyway', 'A child came to After School anyway', { id: 'ak-anyway' }, 'big')) + '</div>' : '';
    return head + camp + (today.length ? breaksHtml(ctx) : '') + '<div class="gn-tools">' +
      (hasDays ? seg(ctx, 'Day', 'ak-day', day, [['', 'Everyone']].concat(k.DAYS.map(function (row) { return [row[0], row[1]]; }))) : '') +
      seg(ctx, 'Who to show', 'ak-show', show, [['', 'All'], ['todo', 'Not here yet'], ['here', 'Here'], ['left', 'Picked up']]) + '</div>' +
      (today.length ? '<section class="gn-card">' + tableHtml(ctx, body, today, money) + '</section>' : '') +
      (rest.length ? '<section class="gn-card"><h2>' + (today.length ? 'Not today' : body.camp ? 'No After School today' : 'Nobody comes today') + '</h2>' + tableHtml(ctx, body, rest, money) + '</section>' : '') +
      (today.length || rest.length ? '' : '<div class="gn-empty"><p>Nobody matches this.</p></div>');
  }

  function find(ctx, id) { var body = data(ctx).body; return body ? body.kids.filter(function (kid) { return kid.memberId === id; })[0] : null; }
  /** The server's new facts go onto the row. What only this list knows stays. */
  function merge(kid, fresh) { Object.keys(fresh).forEach(function (key) { if (key !== 'visit') kid[key] = fresh[key]; }); }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('ak-') !== 0) return false;
    if (act === 'ak-day' || act === 'ak-show') kit().fresh();
    if (act === 'ak-day') day = el.getAttribute('data-val') || '';
    else if (act === 'ak-show') show = el.getAttribute('data-val') || '';
    else if (act === 'ak-more') more[el.getAttribute('data-id')] = !more[el.getAttribute('data-id')];
    else if (act === 'ak-retry') kit().stale('after|');
    else if (act === 'ak-open') ctx.openMember(el.getAttribute('data-id'));
    else if (act === 'ak-anyway') { anyway = true; kit().fresh(); ctx.side.focusOn('ak-show-all'); }
    else if (act === 'ak-camp') { ctx.go('#camps/' + el.getAttribute('data-id')); return true; }
    else if (act === 'ak-go') { ctx.side.to(PLACE); ctx.moved(); return true; }
    else if (act === 'ak-told') {
      var about = find(ctx, el.getAttribute('data-id')), one = about && toldOf(about);
      if (one) root.CrmGnBooking.openTold(ctx, about, one, PLACE, el.id);
      return true;
    }
    else if (act === 'ak-edit') {
      var kid = find(ctx, el.getAttribute('data-id'));
      var body = data(ctx).body;
      if (kid) kit().openForm(ctx, kid, { memberId: kid.memberId, may: body.may, days: true, changed: function (fresh) { merge(find(ctx, kid.memberId) || kid, fresh); } }, el.id);
      return true;
    }
    ctx.render();
    return true;
  }

  root.CrmAfterSchool = {
    page: page, data: data, on: on, how: how, counts: counts, breaksHtml: breaksHtml, tuitionHtml: tuitionHtml, merge: merge, handle: handle, onInput: function () { return false; },
    reset: function () { day = ''; show = ''; more = {}; anyway = false; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
