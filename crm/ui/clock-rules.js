/* The rules of the staff clock, the schedule and time off. Nothing is drawn and nothing is sent here.
 *
 * The records stay in the Firebase realtime database under ceo/timeclock/, where the classic dashboard, the
 * clock at /#clock and the Slack server read them. So every shape here is the classic one (the tc* functions in
 * classic.html), and crm/test/staff-clock-rules.test.ts runs both on the same input. Do not add a field without
 * looking there first.
 *
 * `d` is the whole ceo/timeclock record. A function that changes something returns what to save, as
 * { 'place under timeclock': value or null }, all of it in one save.
 *
 * Dates are 'YYYY-MM-DD' and a day is a day in Wisconsin, wherever the computer is. */
(function (root) {
  var ZONE = 'America/Chicago';
  var LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
  var NINJA = ['goninjaW', 'goninjaV'];
  var LOCS = [
    { id: 'waunakee', name: 'LVLUP Waunakee', short: 'Waunakee' },
    { id: 'eastmad', name: 'LVLUP East Madison', short: 'East Madison' },
    { id: 'verona', name: 'LVLUP Verona', short: 'Verona' },
    { id: 'deforest', name: 'LVLUP DeForest', short: 'DeForest' },
    { id: 'goninjaW', name: 'Go Ninja Waunakee', short: 'GN Waunakee' },
    { id: 'goninjaV', name: 'Go Ninja Verona', short: 'GN Verona' },
  ];
  var DAY = 86400000;
  var MISSED_HOURS = 16; // an open punch this old is a forgotten clock-out
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function two(n) { return String(n).padStart(2, '0'); }
  function people() { return root.LvlupClockPeople || { off: [], full: {}, last: {}, hidden: { ids: [], bare: [] }, also: [] }; }
  function low(text) { return String(text || '').trim().toLowerCase(); }
  function newId(kind, now) { return kind + now.toString(36) + Math.random().toString(36).slice(2, 5); }

  /* ---- Days and times ---- */

  var clock = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function wall(ms) {
    var out = {};
    clock.formatToParts(new Date(ms)).forEach(function (part) { out[part.type] = part.value; });
    return out;
  }
  function dateKey(ms) { var at = wall(ms); return at.year + '-' + at.month + '-' + at.day; }
  /** '16:05' */
  function hm(ms) { if (!ms) return ''; var at = wall(ms); return at.hour + ':' + at.minute; }
  function padTime(time) { if (!time) return ''; var at = String(time).split(':'); return two(parseInt(at[0], 10) || 0) + ':' + two(parseInt(at[1], 10) || 0); }
  function ahead(ms) { var at = wall(ms); return Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second) - Math.floor(ms / 1000) * 1000; }
  /** The moment it is `time` on that day in Wisconsin. A time the clocks skip in March is an hour later. */
  function msAt(day, time) {
    if (!time) return null;
    var utc = Date.parse(day + 'T' + padTime(time) + ':00Z');
    if (isNaN(utc)) return null;
    var before = ahead(utc - DAY);
    var after = ahead(utc + DAY);
    if (before !== after && ahead(utc - before) !== before && ahead(utc - after) === after) return utc - after;
    return utc - before;
  }
  function noon(day) { return new Date(day + 'T12:00:00Z'); }
  function addDays(day, count) { var at = noon(day); at.setUTCDate(at.getUTCDate() + count); return at.toISOString().slice(0, 10); }
  function dow(day) { return noon(day).getUTCDay(); }
  function monday(day) { return addDays(day, -((dow(day) + 6) % 7)); }
  /** The seven days from a Monday. */
  function week(from) { return [0, 1, 2, 3, 4, 5, 6].map(function (i) { return addDays(from, i); }); }
  function isDay(day) { return /^\d{4}-\d{2}-\d{2}$/.test(day || '') && !isNaN(noon(day)) && noon(day).toISOString().slice(0, 10) === day; }
  function isTime(time) { return /^\d{1,2}:\d{2}$/.test(time || '') && Number(time.split(':')[0]) < 24 && Number(time.split(':')[1]) < 60; }
  /** How many days from one to the other, both counted. */
  function daysIn(from, to) { var many = Math.round((noon(to || from) - noon(from)) / DAY) + 1; return isNaN(many) ? 1 : Math.max(1, many); }
  function range(from, to) { var out = []; for (var day = from; day <= to && out.length < 800; day = addDays(day, 1)) out.push(day); return out; }

  /** '4:05 PM' */
  function timeOf(ms) { if (!ms) return ''; var at = wall(ms); var h = Number(at.hour); return (h % 12 || 12) + ':' + at.minute + ' ' + (h < 12 ? 'AM' : 'PM'); }
  /** '4p', '4:30p' */
  function shortTime(time) { if (!time) return ''; var at = String(time).split(':'); var h = parseInt(at[0], 10) || 0; var m = parseInt(at[1], 10) || 0; return (h % 12 || 12) + (m ? ':' + two(m) : '') + (h < 12 ? 'a' : 'p'); }
  /** 'Mon, Dec 28', and the year when it is another one than `near`. */
  function dayWords(day, near) { if (!isDay(day)) return String(day || ''); var at = noon(day); return DOW[at.getUTCDay()] + ', ' + MON[at.getUTCMonth()] + ' ' + at.getUTCDate() + (near && near.slice(0, 4) !== day.slice(0, 4) ? ', ' + day.slice(0, 4) : ''); }
  function monthDay(day) { return Number(day.slice(5, 7)) + '/' + Number(day.slice(8, 10)); }
  /** The words classic saves with a posted week: '12/28–1/3'. */
  function weekLabel(from) { return monthDay(from) + '–' + monthDay(addDays(from, 6)); }
  function hours(mins) { return mins ? (mins / 60).toFixed(1).replace(/\.0$/, '') + 'h' : '0h'; }
  function dayCount(n) { n = Number(n) || 0; return n % 1 ? n.toFixed(1) : String(n); }

  /* ---- People ---- */

  function staff(d) {
    var all = (d && d.staff) || {};
    return Object.keys(all).map(function (id) { return Object.assign({ id: id }, all[id] || {}); })
      .sort(function (a, b) { return (a.name || '').localeCompare(b.name || ''); });
  }
  function person(d, id) { return Object.assign({ id: id }, ((d && d.staff) || {})[id] || {}); }
  function label(one) {
    var list = people();
    var id = one.id || '';
    var email = low(one.email);
    if (list.full[id] || list.full[email]) return list.full[id] || list.full[email];
    var raw = String(one.name || '').trim();
    var parts = raw.split(/\s+/).filter(Boolean);
    if (!raw || (parts.length > 1 && parts[parts.length - 1].length > 1)) return raw;
    var last = list.last[id] || list.last[email] || '';
    if (!last || low(raw) === low(last) || low(raw).endsWith(' ' + low(last))) return raw;
    return raw + ' ' + last;
  }
  function nameOf(d, id) { return label(person(d, id)) || id || ''; }
  function schedStaff(d) {
    var list = people();
    return staff(d).filter(function (one) {
      if (list.off.indexOf(one.id) >= 0 || /^(jam|grok bot)$/i.test((one.name || '').trim())) return false;
      return list.hidden.ids.indexOf(one.id) < 0 && !(list.hidden.bare.indexOf(low(one.name)) >= 0 && !one.loc && !low(one.email));
    }).sort(function (a, b) { return label(a).localeCompare(label(b)); });
  }
  /** Who punches. Somebody marked `scheduleOnly` is on the schedule and not on the clock. */
  function clockStaff(d) { return staff(d).filter(function (one) { return !one.scheduleOnly && people().off.indexOf(one.id) < 0; }); }
  function listed(one, list) {
    return list.some(function (row) { return row.ids.indexOf(one.id) >= 0 || row.emails.indexOf(low(one.email)) >= 0 || (!!row.nameHas && String(one.name || '').toLowerCase().indexOf(row.nameHas) >= 0); });
  }
  /** Shows at this school also without a shift there. The home school alone does not do it. */
  function worksAt(one, loc) {
    if (one.schedAll && LVLUP.indexOf(loc) >= 0) return true;
    if (Array.isArray(one.schedLocs) && one.schedLocs.indexOf(loc) >= 0) return true;
    return listed(one, people().also.filter(function (row) { return row.loc === loc; }));
  }
  function postedAt(one, loc) { return listed(one, people().also.filter(function (row) { return row.loc === loc && row.posted; })); }
  function isNinja(loc) { return NINJA.indexOf(loc) >= 0; }
  function place(id) { return LOCS.filter(function (row) { return row.id === id; })[0] || { id: id, name: id || '', short: id || '' }; }
  /** The clock record of a login: the same email. Without one, the same full name, if only one person has it. */
  function mine(d, email, name) {
    var all = staff(d);
    var hit = low(email) ? all.filter(function (one) { return low(one.email) === low(email); })[0] : null;
    if (hit) return hit.id;
    var same = low(name).indexOf(' ') > 0 ? all.filter(function (one) { return !low(one.email) && low(one.name) === low(name); }) : [];
    return same.length === 1 ? same[0].id : '';
  }

  /* ---- Who may do what. `who` is { role, email, me, schools } with a classic role: admin, ops, lead, frontdesk ---- */

  /** The role for these pages. `rec` is staff/{email} in Firebase, `crm` is what the CRM server says. The lower one counts. */
  function roleOf(rec, crm, guessed) {
    var classic = rec && ['admin', 'ops', 'lead', 'frontdesk'].indexOf(rec.dashRole) >= 0 ? rec.dashRole : '';
    if (crm === 'owner' || crm === 'admin') return 'admin';
    // A coach can have `ops` in the classic record. The CRM knows better.
    if (crm !== 'school_lead' && crm !== 'ops') return 'frontdesk';
    if (guessed && !classic) return 'frontdesk';
    if (classic === 'frontdesk' || classic === 'lead') return classic;
    // "Manager" in the CRM is a school lead or operations in the classic record.
    return crm === 'ops' || classic === 'ops' ? 'ops' : 'lead';
  }
  /** The schools a login leads. `allowed` is what the CRM server says: null for every school, and an empty list for none. */
  function schoolsOf(rec, allowed) {
    var raw = rec && rec.schools;
    var ids = LOCS.map(function (row) { return row.id; }).filter(function (id) { return Array.isArray(raw) ? raw.indexOf(id) >= 0 : !!(raw && raw[id]); });
    return ids.length ? ids : (allowed || LOCS.map(function (row) { return row.id; }));
  }
  function emailKey(email) { return low(email).replace(/\./g, ','); }
  /** null: every shift. Else the schools, and `self` when their own shifts count too. */
  function scope(d, who) {
    if (who.role === 'admin' || who.role === 'ops') return null;
    if (who.role !== 'lead') return { locs: [], self: '', none: true };
    var set = ((d && d.schedulers) || {})[emailKey(who.email)];
    if (set && ((Array.isArray(set.locs) && set.locs.length) || set.self)) return { locs: set.locs || [], self: set.self ? who.me || '' : '' };
    return { locs: who.schools || [], self: who.me || '' };
  }
  function canEdit(d, who, loc, id) {
    var at = scope(d, who);
    if (!at) return true;
    if (at.none) return false;
    return (!!id && !!at.self && id === at.self) || (!!loc && at.locs.indexOf(loc) >= 0);
  }
  function canAdd(d, who, id, loc) {
    var at = scope(d, who);
    if (!at) return true;
    if (at.none) return false;
    if (id && at.self && id === at.self) return true;
    return loc ? at.locs.indexOf(loc) >= 0 : at.locs.length > 0;
  }
  /** `edit` some shifts, `decide` time off, `post` a week, `hours`, `setup`. */
  function may(who, what) {
    if (who.role === 'admin') return true;
    if (what === 'setup') return false;
    if (what === 'post' || what === 'hours') return who.role === 'ops';
    return who.role === 'ops' || who.role === 'lead';
  }

  /* ---- Shifts ---- */

  /** What is planned, posted or not. */
  function planned(d, id, day) {
    var all = (((d && d.schedule) || {})[id] || {})[day] || {};
    return Object.keys(all).filter(function (sid) { return all[sid]; }).map(function (sid) { return Object.assign({ sid: sid }, all[sid]); })
      .sort(function (a, b) { return (a.start || '').localeCompare(b.start || ''); });
  }
  function shiftMins(shift) {
    function mins(time) { var at = String(time || '').split(':'); return (parseInt(at[0], 10) || 0) * 60 + (parseInt(at[1], 10) || 0); }
    var many = mins(shift.end) - mins(shift.start);
    return many < 0 ? many + 1440 : many;
  }
  function weekMins(d, id, days) { return days.reduce(function (sum, day) { return planned(d, id, day).reduce(function (n, shift) { return n + shiftMins(shift); }, sum); }, 0); }
  function sig(day, shift) { return [day, shift.start || '', shift.end || '', shift.loc || '', shift.role || ''].join('|'); }
  function postedWeek(d, from) { return ((d && d.schedulePublished) || {})[from] || null; }
  /** What staff see: only the posted week, never the plan. */
  function posted(d, id, day) {
    var rec = postedWeek(d, monday(day));
    var list = (rec && rec.snap && rec.snap[id]) || [];
    return Object.keys(list).map(function (key) { return list[key]; }).filter(Boolean).map(function (text) {
      var at = String(text).split('|');
      return { day: at[0], start: at[1] || '', end: at[2] || '', loc: at[3] || '', role: at[4] || '' };
    }).filter(function (shift) { return shift.day === day; }).sort(function (a, b) { return a.start.localeCompare(b.start); });
  }
  function postedMins(d, id, days) { return days.reduce(function (sum, day) { return posted(d, id, day).reduce(function (n, shift) { return n + shiftMins(shift); }, sum); }, 0); }
  function snapshot(d, from) {
    var out = {};
    schedStaff(d).forEach(function (one) {
      week(from).forEach(function (day) { planned(d, one.id, day).forEach(function (shift) { (out[one.id] = out[one.id] || []).push(sig(day, shift)); }); });
      if (out[one.id]) out[one.id].sort();
    });
    return out;
  }
  function lines(list) { return list ? Object.keys(list).map(function (key) { return list[key]; }).join('¶') : ''; }
  /** Whose shifts are not as posted. */
  function changed(before, now) {
    return Object.keys(Object.assign({}, before, now)).filter(function (id) { return lines((before || {})[id]) !== lines((now || {})[id]); });
  }
  function unposted(d, from) { var rec = postedWeek(d, from); return changed((rec && rec.snap) || {}, snapshot(d, from)); }

  function sees(locs, loc) { return !locs || locs.indexOf(loc) >= 0; }
  /** The rows of a week. `locs` null is everybody. Else who has a shift there that week, and who works there anyway. */
  function rows(d, days, locs) {
    var all = schedStaff(d);
    if (!locs) return all;
    return all.filter(function (one) {
      return locs.some(function (loc) { return worksAt(one, loc); }) || days.some(function (day) { return planned(d, one.id, day).some(function (shift) { return sees(locs, shift.loc); }); });
    });
  }
  function postedRows(d, days, locs) {
    var all = schedStaff(d);
    if (!locs) return all;
    return all.filter(function (one) {
      return locs.some(function (loc) { return postedAt(one, loc); }) || days.some(function (day) { return posted(d, one.id, day).some(function (shift) { return sees(locs, shift.loc); }); });
    });
  }

  function shiftRow(shift) { return { start: shift.start, end: shift.end, loc: shift.loc, role: String(shift.role || '').trim() || null }; }
  function at(id, day, sid) { return 'schedule/' + id + '/' + day + '/' + sid; }
  function one(key, value) { var out = {}; out[key] = value; return out; }
  /** A new shift, or a change of one: `was` is { id, day, sid } where it stood. Another person or day is a move. */
  function saveShift(shift, was, now) {
    var stays = was && was.id === shift.id && was.day === shift.day;
    var out = one(at(shift.id, shift.day, stays ? was.sid : newId('s_', now)), shiftRow(shift));
    if (was && !stays) out[at(was.id, was.day, was.sid)] = null;
    return out;
  }
  function dropShift(was) { return one(at(was.id, was.day, was.sid), null); }
  /** Whether a person has approved time off on a day. */
  function isOff(d, id, day) { var off = offOn(d, id, day); return !!off && off.kind === 'approved'; }
  /** The week before, added to this one. Nothing in this week is taken away. `off` are the shifts that would land on approved
   *  time off, as [{ id, day }]. With `leaveOff` those are not copied. */
  function copyWeek(d, who, from, locs, now, leaveOff) {
    var out = {};
    var many = 0;
    var there = 0;
    var off = [];
    schedStaff(d).forEach(function (one) {
      function fits(shift) { return sees(locs, shift.loc) && canEdit(d, who, shift.loc, one.id); }
      week(from).forEach(function (day) {
        there += planned(d, one.id, day).filter(fits).length;
        var free = isOff(d, one.id, day);
        planned(d, one.id, addDays(day, -7)).filter(fits).forEach(function (shift) {
          if (free) { off.push({ id: one.id, day: day }); if (leaveOff) return; }
          out[at(one.id, day, newId('s_', now) + (many += 1).toString(36))] = { start: shift.start, end: shift.end, loc: shift.loc, role: shift.role || null };
        });
      });
    });
    return { save: out, many: many, there: there, off: off };
  }
  /** Post a week. `tell` is all, affected or none. `slack` is what the Slack server needs, or null. */
  function post(d, from, tell, note, now) {
    var cur = snapshot(d, from);
    var who = unposted(d, from);
    var out = one('schedulePublished/' + from, { snap: cur, publishedAt: now, label: weekLabel(from) });
    note = String(note || '').trim();
    if (tell !== 'none') out['notices/scheduleUpdated'] = { weekKey: from, label: weekLabel(from), ts: now, mode: tell, affected: tell === 'affected' ? who : [], note: note || null };
    return { save: out, slack: tell === 'none' ? null : { mode: tell, weekLabel: weekLabel(from), affectedIds: who, note: note } };
  }
  /** The "schedule changed" line. It goes by itself after a week. */
  function notice(d, now) { var row = ((d && d.notices) || {}).scheduleUpdated; return row && row.ts && now - row.ts <= 7 * DAY ? row : null; }

  /* ---- Shifts somebody else covers ---- */

  function trades(d) { var all = (d && d.trades) || {}; return Object.keys(all).map(function (id) { return Object.assign({ id: id }, all[id] || {}); }).filter(function (row) { return row.status !== 'cancelled'; }).sort(function (a, b) { return (b.offeredAt || 0) - (a.offeredAt || 0); }); }
  /** A posted shift, if the plan still has it as posted. Only such a shift can be given away. */
  function offerable(d, id, day) {
    var out = posted(d, id, day).map(function (shift) { return planned(d, id, day).filter(function (row) { return sig(day, row) === sig(day, shift); })[0]; }).filter(Boolean);
    return out.filter(function (row) { return !trades(d).some(function (trade) { return trade.empId === id && trade.sid === row.sid && (trade.status === 'open' || trade.status === 'covered'); }); });
  }
  function offer(id, day, shift, reason, now) {
    return one('trades/' + newId('tr_', now), { empId: id, dateKey: day, sid: shift.sid, start: shift.start, end: shift.end, loc: shift.loc, reason: String(reason || '').trim() || null, status: 'open', offeredAt: now });
  }
  function cover(tradeId, id, now) {
    var out = {};
    out['trades/' + tradeId + '/status'] = 'covered';
    out['trades/' + tradeId + '/coverBy'] = id;
    out['trades/' + tradeId + '/coveredAt'] = now;
    return out;
  }
  /** The shift of an offer as it is planned now, or null when it is gone. `moved`: its times or school are not as offered. */
  function tradeShift(d, trade) {
    var shift = planned(d, trade.empId, trade.dateKey).filter(function (row) { return row.sid === trade.sid; })[0];
    return shift ? Object.assign({}, shift, { moved: ['start', 'end', 'loc'].some(function (key) { return (shift[key] || '') !== (trade[key] || ''); }) }) : null;
  }
  /** `answer` is approved, or open to look for somebody else. null when the shift is not there any more. The other person gets
   *  the shift as it is now. (Classic gives them the times it had when it was offered.) */
  function decideTrade(d, trade, answer, now) {
    var out = {};
    if (answer === 'approved') {
      var shift = tradeShift(d, trade);
      if (!shift || !trade.coverBy) return null;
      out[at(trade.coverBy, trade.dateKey, newId('s_', now))] = { start: shift.start, end: shift.end, loc: shift.loc, role: shift.role || null };
      out[at(trade.empId, trade.dateKey, trade.sid)] = null;
    }
    out['trades/' + trade.id + '/status'] = answer;
    out['trades/' + trade.id + '/decidedAt'] = now;
    return out;
  }
  function dropTrade(id) { return one('trades/' + id, null); }

  /* ---- Time off ---- */

  function timeOff(d) { var all = (d && d.timeoff) || {}; return Object.keys(all).map(function (id) { return Object.assign({ id: id }, all[id] || {}, { status: (all[id] && all[id].status) || 'pending' }); }).sort(function (a, b) { return (b.reqAt || 0) - (a.reqAt || 0); }); }
  /** Whether a person is off on a day: { kind: 'approved' or 'pending', items }. */
  function offOn(d, id, day) {
    var hits = timeOff(d).filter(function (row) { return row.empId === id && row.start && day >= row.start && day <= (row.end || row.start); });
    var kinds = ['approved', 'pending'].map(function (kind) { return { kind: kind, items: hits.filter(function (row) { return row.status === kind; }) }; });
    return kinds.filter(function (row) { return row.items.length; })[0] || null;
  }
  function offWords(items) {
    var paid = items.some(function (row) { return row.type === 'pto'; });
    return paid && items.some(function (row) { return row.type !== 'pto'; }) ? 'Time off' : paid ? 'PTO' : 'Unpaid';
  }
  function kindFor(one, type) { return one.fullTime && type === 'pto' ? 'pto' : 'unpaid'; }
  function offRow(d, ask) {
    return { empId: ask.empId, start: ask.start, end: ask.end, days: daysIn(ask.start, ask.end), type: kindFor(person(d, ask.empId), ask.type), note: String(ask.note || '').trim() || null };
  }
  /** What is wrong with a request, in words, or ''. */
  function askWrong(ask) {
    if (!ask.empId) return 'Pick who the time off is for.';
    if (!isDay(ask.start) || !isDay(ask.end)) return 'Pick a first and a last day.';
    return ask.end < ask.start ? 'The last day is before the first day.' : '';
  }
  /** `via` is kiosk or dash, as in classic. */
  function askOff(d, ask, via, now) { return one('timeoff/' + newId('to_', now), Object.assign(offRow(d, ask), { status: 'pending', reqAt: now, reqVia: via })); }
  /** The paid days of a request always stand in the same place. So a second yes writes the same row again, and never a second one. */
  function ptoId(id) { return 'p_' + id; }
  function ptoRow(id, request, now) {
    var end = request.end && request.end !== request.start ? ' (' + request.start + '→' + request.end + ')' : '';
    return { date: request.start, days: request.days || 1, note: 'Approved time off' + end, enteredAt: now, fromRequest: id };
  }
  /** A manager writes down time off that is already decided. */
  function giveOff(d, ask, now) {
    var id = newId('to_', now);
    var row = Object.assign(offRow(d, ask), { status: 'approved', reqAt: now, decidedAt: now, reqVia: 'schedule' });
    var out = {};
    if (row.type === 'pto') { row.ptoLogged = ptoId(id); out['pto/' + row.empId + '/' + row.ptoLogged] = ptoRow(id, row, now); }
    out['timeoff/' + id] = row;
    return out;
  }
  /** Yes or no to a request. All of it is written each time, also what this page thinks is there already: somebody else may have
   *  answered a moment ago. The last answer counts, for the days and for the paid days. */
  function decideOff(row, status, now) {
    var out = {};
    var base = 'timeoff/' + row.id + '/';
    out[base + 'status'] = status;
    out[base + 'decidedAt'] = now;
    if (status === 'approved' && row.type === 'pto' && !(row.status === 'approved' && row.ptoLogged)) {
      var eid = row.ptoLogged || ptoId(row.id);
      out['pto/' + row.empId + '/' + eid] = ptoRow(row.id, row, now);
      out[base + 'ptoLogged'] = eid;
    }
    if (status !== 'approved' && (row.ptoLogged || row.type === 'pto')) {
      unpaid(row, out);
      out[base + 'ptoLogged'] = null;
    }
    return out;
  }
  /** The paid days of a request, taken off. Before December 2026 the row had an id of its own, which stands in ptoLogged. */
  function unpaid(row, out) {
    out['pto/' + row.empId + '/' + ptoId(row.id)] = null;
    if (row.ptoLogged) out['pto/' + row.empId + '/' + row.ptoLogged] = null;
  }
  /** Takes a request away. Paid days that were counted for it come back. (Classic forgets that.) */
  function dropOff(row) {
    var out = one('timeoff/' + row.id, null);
    if (row.ptoLogged || row.type === 'pto') unpaid(row, out);
    return out;
  }

  function ymd(y, m, day) { return new Date(Date.UTC(y, m - 1, day, 12)).toISOString().slice(0, 10); }
  /** The paid-days year of a person: { start, end (the first day of the next one), allot, used, left }. */
  function pto(d, one, today) {
    var anchor = /^\d{2}-\d{2}$/.test(one.ptoAnchor || '') ? one.ptoAnchor : '01-01';
    var m = Number(anchor.slice(0, 2));
    var day = Number(anchor.slice(3));
    var year = Number(today.slice(0, 4));
    var start = ymd(year, m, day);
    if (today < start) start = ymd(year - 1, m, day);
    var end = ymd(Number(start.slice(0, 4)) + 1, m, day);
    var allot = parseFloat(one.ptoDays) || 0;
    if (one.hireDate && one.ptoFirstYearDays != null) {
      var first = Number(one.hireDate.slice(0, 4));
      if (one.hireDate < ymd(first, m, day)) first -= 1;
      if (Number(start.slice(0, 4)) <= first) allot = parseFloat(one.ptoFirstYearDays) || allot;
    }
    var used = ptoRows(d, one.id).reduce(function (sum, row) { return row.date >= start && row.date < end ? sum + (Number(row.days) || 0) : sum; }, 0);
    return { start: start, end: end, allot: allot, used: used, left: allot - used };
  }
  function ptoRows(d, id) { var all = ((d && d.pto) || {})[id] || {}; return Object.keys(all).map(function (eid) { return Object.assign({ eid: eid }, all[eid] || {}); }).filter(function (row) { return !!row.date; }).sort(function (a, b) { return b.date.localeCompare(a.date); }); }
  function addPto(id, day, days, note, now) { return one('pto/' + id + '/' + newId('p_', now), { date: day, days: days, note: String(note || '').trim() || null, enteredAt: now }); }
  function ptoDays(d, id, from, to) { return ptoRows(d, id).reduce(function (sum, row) { return row.date >= from && row.date <= to ? sum + (Number(row.days) || 0) : sum; }, 0); }

  /* ---- Paid holidays: the list in the work agreement, and what an owner hid or added ---- */

  function nth(y, m, weekday, n) { var first = dow(ymd(y, m, 1)); return ymd(y, m, 1 + (weekday - first + 7) % 7 + (n - 1) * 7); }
  function lastOf(y, m, weekday) { var end = ymd(y, m + 1, 0); return addDays(end, -((dow(end) - weekday + 7) % 7)); }
  function standard(y) {
    return [[ymd(y, 1, 1), 'New Year\'s Day'], [nth(y, 1, 1, 3), 'MLK Jr. Day'], [lastOf(y, 5, 1), 'Memorial Day'], [ymd(y, 7, 4), 'Independence Day'], [nth(y, 9, 1, 1), 'Labor Day'],
      [nth(y, 11, 4, 4), 'Thanksgiving'], [ymd(y, 12, 24), 'Christmas Eve'], [ymd(y, 12, 25), 'Christmas Day'], [ymd(y, 12, 31), 'New Year\'s Eve']];
  }
  /** { day: name } for these years. */
  function holidays(d, years) {
    var out = {};
    years.forEach(function (y) { standard(Number(y)).forEach(function (row) { out[row[0]] = row[1]; }); });
    var own = (d && d.holidays) || {};
    Object.keys(own).forEach(function (day) { if (own[day] && own[day].off) delete out[day]; else if (own[day] && own[day].name) out[day] = own[day].name; });
    return out;
  }
  function holiday(d, day) { return holidays(d, [day.slice(0, 4)])[day] || ''; }
  function nextHolidays(d, today, many) {
    var y = Number(today.slice(0, 4));
    var all = holidays(d, [y, y + 1]);
    return Object.keys(all).filter(function (day) { return day >= today; }).sort().slice(0, many).map(function (day) { return { day: day, name: all[day] }; });
  }
  /** Every holiday an owner can hide or take away: { day, name, own, hidden }. */
  function holidayList(d, today) {
    var y = Number(today.slice(0, 4));
    var own = (d && d.holidays) || {};
    var out = standard(y).concat(standard(y + 1)).map(function (row) { return { day: row[0], name: row[1], own: false, hidden: !!(own[row[0]] && own[row[0]].off) }; });
    var known = out.map(function (row) { return row.day; });
    Object.keys(own).forEach(function (day) { if (own[day] && !own[day].off && own[day].name && known.indexOf(day) < 0) out.push({ day: day, name: own[day].name, own: true, hidden: false }); });
    return out.sort(function (a, b) { return a.day.localeCompare(b.day); });
  }

  /* ---- Punches ---- */

  function punches(d, id, day) {
    var all = (((d && d.entries) || {})[id] || {})[day] || {};
    return Object.keys(all).filter(function (eid) { return all[eid] && all[eid].inAt; }).map(function (eid) { return Object.assign({ eid: eid }, all[eid]); }).sort(function (a, b) { return a.inAt - b.inAt; });
  }
  /** The punch that has no end yet: { day, eid, row }, or null. */
  function openPunch(d, id) {
    var days = Object.keys(((d && d.entries) || {})[id] || {}).sort();
    for (var i = 0; i < days.length; i += 1) {
      var hit = punches(d, id, days[i]).filter(function (row) { return !row.outAt; })[0];
      if (hit) return { day: days[i], eid: hit.eid, row: hit };
    }
    return null;
  }
  /** From when to when a punch goes. One without an end goes to midnight, and no longer than 16 hours. */
  function reach(day, row, end) { return [row.inAt, end || row.outAt || Math.min(row.inAt + MISSED_HOURS * 3600000, msAt(addDays(day, 1), '00:00'))]; }
  function meets(a, b) { return a[0] < b[1] && b[0] < a[1]; }
  /** The punches of a day that are at the same time as another one of this person: their ids. Those hours count twice. */
  function twice(d, id, day) {
    var near = [addDays(day, -1), day, addDays(day, 1)].reduce(function (all, on) { return all.concat(punches(d, id, on).map(function (row) { return { day: on, eid: row.eid, at: reach(on, row) }; })); }, []);
    return near.filter(function (one) { return one.day === day && near.some(function (other) { return (other.eid !== one.eid || other.day !== day) && meets(one.at, other.at); }); }).map(function (one) { return one.eid; });
  }
  /** A kept punch meets what the database has. `all` is every punch of the person there, by day. `row` is a punch as
   *  clock-store.js keeps it; for a clock in, `row.end` is the time of its clock out when that waits too.
   *  { all: what it has to be now }, and maybe `moved`: the punch it became part of, or `stop`: why it is not used. */
  function settle(all, row) {
    all = all || {};
    var base = 'entries/' + row.id + '/' + row.day + '/' + row.eid;
    var there = (all[row.day] || {})[row.eid];
    function put(day, eid, change) {
      var out = Object.assign({}, all);
      out[day] = Object.assign({}, out[day]);
      out[day][eid] = Object.assign({}, out[day][eid], change);
      return out;
    }
    if (row.way === 'out') {
      var end = row.save[base + '/outAt'];
      // Clocked out on another device, or a manager typed the end or took the punch away. The clock says so.
      if (!there) return { all: all, stop: 'none' };
      if (there.outAt) return there.outAt === end ? { all: all } : { all: all, stop: 'other', other: there.outAt };
      if (end <= there.inAt) return { all: all, stop: 'time' };
      var change = {};
      Object.keys(row.save).forEach(function (key) { change[key.slice(base.length + 1)] = row.save[key]; });
      return { all: put(row.day, row.eid, change) };
    }
    // It may be there already: the answer was lost, or somebody typed the time meanwhile. Then it is not written again.
    if (there && there.inAt) return { all: all };
    var start = row.save[base];
    var mine = reach(row.day, start, row.end);
    var d = { entries: {} };
    d.entries[row.id] = all;
    var hits = [];
    Object.keys(all).forEach(function (day) { punches(d, row.id, day).forEach(function (one) { if (meets(mine, reach(day, one))) hits.push({ day: day, eid: one.eid, row: one }); }); });
    if (!hits.length) return { all: put(row.day, row.eid, start) };
    var hit = hits[0];
    // They pressed on two devices. It stays one punch, with the earlier start.
    if (hits.length === 1 && !hit.row.outAt && hit.day === row.day) return { all: start.inAt < hit.row.inAt ? put(hit.day, hit.eid, start) : all, moved: { day: hit.day, eid: hit.eid } };
    return { all: all, stop: 'twice', from: hit.row.inAt, to: hit.row.outAt || null };
  }
  function forgotten(open, now) { return !!open && (open.day !== dateKey(now) || now - open.row.inAt > MISSED_HOURS * 3600000); }
  function missed(d, now) {
    var out = [];
    var all = (d && d.entries) || {};
    Object.keys(all).forEach(function (id) {
      Object.keys(all[id] || {}).forEach(function (day) {
        punches(d, id, day).forEach(function (row) { if (!row.outAt && forgotten({ day: day, row: row }, now)) out.push({ id: id, day: day, eid: row.eid, inAt: row.inAt, name: person(d, id).name || id }); });
      });
    });
    return out.sort(function (a, b) { return a.inAt - b.inAt; });
  }

  function meters(aLat, aLng, bLat, bLng) {
    function rad(x) { return x * Math.PI / 180; }
    var s = Math.pow(Math.sin(rad(bLat - aLat) / 2), 2) + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.pow(Math.sin(rad(bLng - aLng) / 2), 2);
    return Math.round(2 * 6371000 * Math.asin(Math.sqrt(s)));
  }
  function far(m) { return m == null ? '' : m > 1000 ? (m / 1000).toFixed(1) + ' km' : m + ' m'; }
  /** Where a position is: the nearest school, and whether that is close enough. A phone inside a building is often
   *  100 to 300 meters off, so what the phone says about its own error counts for the person. */
  function fence(d, pos) {
    var all = (d && d.config) || {};
    var set = Object.keys(all).filter(function (id) { return all[id] && typeof all[id].lat === 'number'; });
    var acc = pos.acc != null ? Math.round(pos.acc) : null;
    var out = { set: set.length > 0, ok: pos.error ? false : null, dist: null, loc: null, acc: acc, error: pos.error || '' };
    if (pos.error || !set.length) return out;
    var best = null;
    set.forEach(function (id) { var m = meters(pos.lat, pos.lng, all[id].lat, all[id].lng); if (!best || m < best.m) best = { id: id, m: m, radius: all[id].radiusM || 150 }; });
    out.dist = best.m;
    out.loc = best.id;
    out.ok = Math.max(0, best.m - (acc || 0)) <= best.radius;
    return out;
  }
  /** Clock in. Only at a school, once the places of the schools are set. { stop: words } or { save, day, eid, fence }.
   *  `offline`: an iPad without internet often cannot say where it is. Then the punch is kept, with the mark of a punch
   *  away from school, so a manager looks at it. */
  function clockIn(d, id, pos, now, offline) {
    var spot = fence(d, pos);
    if (openPunch(d, id)) return { stop: 'already', fence: spot };
    if (spot.set && pos.error && !(offline && pos.error !== 'denied')) return { stop: 'no-place', fence: spot };
    if (spot.set && !spot.ok && !pos.error) return { stop: 'away', fence: spot };
    var day = dateKey(now);
    var eid = 'e_' + now.toString(36);
    return { day: day, eid: eid, fence: spot, save: one('entries/' + id + '/' + day + '/' + eid, { inAt: now, inLat: pos.lat || null, inLng: pos.lng || null, inDist: spot.dist, inAcc: spot.acc, inOk: spot.ok, inLoc: spot.loc }) };
  }
  /** Clock out. Away from school is marked, never refused. */
  function clockOut(d, id, open, pos, now) {
    var spot = fence(d, pos);
    var out = {};
    var row = { outAt: now, outLat: pos.lat || null, outLng: pos.lng || null, outDist: spot.dist, outAcc: spot.acc, outOk: spot.ok, outLoc: spot.loc };
    Object.keys(row).forEach(function (key) { out['entries/' + id + '/' + open.day + '/' + open.eid + '/' + key] = row[key]; });
    return { save: out, fence: spot };
  }
  /** The end of a punch from a time somebody typed. Before the start means after midnight. */
  function endAt(day, inAt, time) {
    if (!isTime(time)) return null;
    var end = msAt(day, time);
    return end < inAt ? msAt(addDays(day, 1), time) : end;
  }
  /** A forgotten clock-out, filled in. `by` is self or manager. Such a time carries a mark in the hours. */
  function fillOut(id, day, eid, end, by, now) {
    var out = {};
    var row = { outAt: end, outOk: true, edited: true, editedAt: now, missedFix: true, manualOut: true, manualBy: by };
    Object.keys(row).forEach(function (key) { out['entries/' + id + '/' + day + '/' + eid + '/' + key] = row[key]; });
    return out;
  }
  function card(d, id, day) { var both = twice(d, id, day); return punches(d, id, day).map(function (row) { return { eid: row.eid, in: hm(row.inAt), out: hm(row.outAt), away: row.inOk === false || row.outOk === false, manual: !!row.manualOut, edited: !!row.edited, wrongClock: !!(row.inClock || row.outClock), twice: both.indexOf(row.eid) >= 0 }; }); }
  /** What somebody changed on a day's card: rows as card() gave them, with `gone` for one taken away and no `eid` for a new one.
   *  A row that says the same as before is left alone. (Classic saves every row again and marks it as typed.)
   *  { save } or { wrong: words }. */
  function saveCard(d, id, day, list, now) {
    var was = {};
    card(d, id, day).forEach(function (row) { was[row.eid] = row; });
    var out = {};
    var wrong = '';
    list.forEach(function (row, i) {
      var base = 'entries/' + id + '/' + day + '/';
      var before = was[row.eid];
      if (row.gone) { if (before) out[base + row.eid] = null; return; }
      if (row.eid && !before) return; // taken away by somebody else meanwhile
      if (before && before.in === row.in && before.out === row.out) return;
      if (!before && !row.in && !row.out) return;
      if (!isTime(row.in)) { wrong = 'Every line needs a time in.'; return; }
      if (row.out && !isTime(row.out)) { wrong = 'A time out is not complete.'; return; }
      var kept = before ? d.entries[id][day][row.eid] : {};
      var inAt = before && before.in === row.in ? kept.inAt : msAt(day, row.in);
      var outAt = row.out ? endAt(day, inAt, row.out) : null;
      // Another start can move the end to another day. The end as it was punched, with its seconds, stays only when it is the same minute.
      if (outAt && kept.outAt > inAt && dateKey(kept.outAt) === dateKey(outAt) && hm(kept.outAt) === hm(outAt)) outAt = kept.outAt;
      if (outAt && outAt <= inAt) { wrong = 'The time out is the same as the time in.'; return; }
      if (outAt && outAt - inAt > MISSED_HOURS * 3600000) { wrong = 'From ' + timeOf(inAt) + ' to ' + timeOf(outAt) + ' would be ' + hours(Math.round((outAt - inAt) / 60000)) + '. Look at both times again.'; return; }
      if (!before) {
        out[base + newId('e_', now) + i] = { inAt: inAt, outAt: outAt, inOk: true, outOk: outAt ? true : null, inLoc: null, edited: true, editedAt: now, manualOut: outAt ? true : null, manualBy: outAt ? 'manager' : null };
        return;
      }
      var set = { edited: true, editedAt: now };
      if (before.in !== row.in) set.inAt = inAt;
      if (outAt !== (kept.outAt || null)) { set.outAt = outAt; set.manualOut = outAt ? true : null; if (outAt) set.manualBy = 'manager'; }
      Object.keys(set).forEach(function (key) { out[base + row.eid + '/' + key] = set[key]; });
    });
    return wrong ? { wrong: wrong } : { save: out };
  }

  /* ---- Hours ---- */

  function dayHours(d, id, day) {
    var out = { mins: 0, open: false, away: false, manual: false, twice: twice(d, id, day).length > 0 };
    punches(d, id, day).forEach(function (row) {
      if (row.outAt) out.mins += (row.outAt - row.inAt) / 60000; else out.open = true;
      if (row.inOk === false || row.outOk === false) out.away = true;
      if (row.manualOut === true) out.manual = true;
    });
    return out;
  }
  /** Everybody with a punch in these days: { id, name, loc, days: [{ day, mins, punches }], mins }. Somebody who was
   *  taken off the clock keeps their hours, with `gone`. `twice` counts the punches at the same time as another one. */
  function pay(d, from, to) {
    var days = range(from, to);
    var on = clockStaff(d);
    var known = on.map(function (one) { return one.id; });
    var left = Object.keys((d && d.entries) || {}).filter(function (id) { return !((d.staff || {})[id]) && known.indexOf(id) < 0; }).sort().map(function (id) { return { id: id, name: '', loc: '', gone: true }; });
    return on.concat(left).map(function (one) {
      var list = days.map(function (day) {
        var rows = punches(d, one.id, day).map(function (row) { return { in: row.inAt, out: row.outAt, mins: row.outAt ? (row.outAt - row.inAt) / 60000 : 0, open: !row.outAt, away: row.inOk === false || row.outOk === false, manual: row.manualOut === true }; });
        return { day: day, punches: rows, mins: rows.reduce(function (sum, row) { return sum + row.mins; }, 0) };
      }).filter(function (row) { return row.punches.length; });
      return { id: one.id, name: one.name || 'Not on the clock any more (' + one.id + ')', loc: one.loc, gone: !!one.gone, days: list, mins: list.reduce(function (sum, row) { return sum + row.mins; }, 0), twice: list.reduce(function (sum, row) { return sum + twice(d, one.id, row.day).length; }, 0) };
    }).filter(function (row) { return row.days.length; });
  }
  /** The same file as the classic page makes, for the bookkeeper. `between` is a tab when it is copied for a sheet. */
  function csv(d, from, to, between) {
    var gap = between || ',';
    var out = [['Location', 'Employee', 'Date', 'Clock In', 'Clock Out', 'Hours']];
    pay(d, from, to).forEach(function (one) {
      var loc = one.loc ? place(one.loc).name : 'Other';
      one.days.forEach(function (day) { day.punches.forEach(function (row) { out.push([loc, one.name, day.day, timeOf(row.in), row.open ? '(still in)' : timeOf(row.out) + (row.manual ? ' * (manual/unverified)' : ''), row.open ? '' : (row.mins / 60).toFixed(2)]); }); });
      var off = ptoDays(d, one.id, from, to);
      out.push([loc, one.name, 'TOTAL ' + from + '→' + to, '', off ? dayCount(off) + 'd PTO' : '', (one.mins / 60).toFixed(2)]);
    });
    return out.map(function (row) { return row.map(function (cell) { return /["\n]/.test(String(cell)) || String(cell).indexOf(gap) >= 0 ? '"' + String(cell).replace(/"/g, '""') + '"' : cell; }).join(gap); }).join('\n');
  }

  /* ---- PIN. The same scrambled form as classic. ---- */

  function pinHash(pin) {
    return root.crypto.subtle.digest('SHA-256', new TextEncoder().encode('lvlup:' + pin)).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }

  root.CrmClockRules = {
    LOCS: LOCS, LVLUP: LVLUP, NINJA: NINJA, MISSED_HOURS: MISSED_HOURS, newId: newId,
    dateKey: dateKey, hm: hm, msAt: msAt, addDays: addDays, dow: dow, monday: monday, week: week, isDay: isDay, isTime: isTime, daysIn: daysIn, range: range, padTime: padTime,
    timeOf: timeOf, shortTime: shortTime, dayWords: dayWords, monthDay: monthDay, weekLabel: weekLabel, hours: hours, dayCount: dayCount, DOW: DOW, MON: MON,
    staff: staff, person: person, label: label, nameOf: nameOf, schedStaff: schedStaff, clockStaff: clockStaff, worksAt: worksAt, postedAt: postedAt, isNinja: isNinja, place: place, mine: mine,
    roleOf: roleOf, schoolsOf: schoolsOf, emailKey: emailKey, scope: scope, canEdit: canEdit, canAdd: canAdd, may: may,
    planned: planned, shiftMins: shiftMins, weekMins: weekMins, sig: sig, postedWeek: postedWeek, posted: posted, postedMins: postedMins, snapshot: snapshot, changed: changed, unposted: unposted, rows: rows, postedRows: postedRows,
    saveShift: saveShift, dropShift: dropShift, copyWeek: copyWeek, post: post, notice: notice,
    trades: trades, offerable: offerable, offer: offer, cover: cover, tradeShift: tradeShift, decideTrade: decideTrade, dropTrade: dropTrade,
    timeOff: timeOff, offOn: offOn, isOff: isOff, offWords: offWords, kindFor: kindFor, askWrong: askWrong, askOff: askOff, giveOff: giveOff, decideOff: decideOff, dropOff: dropOff,
    pto: pto, ptoRows: ptoRows, addPto: addPto, ptoDays: ptoDays, holidays: holidays, holiday: holiday, nextHolidays: nextHolidays, holidayList: holidayList,
    punches: punches, openPunch: openPunch, twice: twice, settle: settle, forgotten: forgotten, missed: missed, meters: meters, far: far, fence: fence, clockIn: clockIn, clockOut: clockOut, endAt: endAt, fillOut: fillOut, card: card, saveCard: saveCard,
    dayHours: dayHours, pay: pay, csv: csv, pinHash: pinHash,
  };
})(typeof window !== 'undefined' ? window : globalThis);
