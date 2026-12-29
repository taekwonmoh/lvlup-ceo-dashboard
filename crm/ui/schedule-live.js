/**
 * The Schedule tab's tools when the desk is live: add, change, cancel, close, put back,
 * and copy classes. Every button waits for the server, and nothing is called saved until
 * it answers. The practice version of these tools stays in class-scheduler.js.
 */
(function (root) {
  'use strict';

  var PROGRAMS = [['taekwondo', 'Taekwondo'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['leadership', 'Leadership'], ['goninja', 'Go Ninja']];
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var REASONS = ['Holiday break', 'Tournament weekend', 'Weather', 'Instructor unavailable', 'Facility closed', 'Special event'];
  var FIRST_TYPES = [['', 'Pick one'], ['mini_tigers', 'Mini Tigers'], ['tigers', 'Tigers'], ['beginners', 'Beginners'], ['teens', 'Teens and adults'], ['adults', 'Adults'], ['fitboxing', 'Fitboxing']];
  var WEEKS_AHEAD = 56;

  // templates and staff are null until the server answers.
  var live = { templates: null, staff: null, closures: [], extend: null, failed: false };
  // What is on screen: view is '', 'class', 'cancel', or 'copy'.
  var at = fresh();
  var host = null;

  function fresh() { return { view: '', draft: null, day: '', picks: {}, tell: false, reason: REASONS[0], reasonText: '', ask: '', copy: {}, busy: false }; }

  function addDays(iso, days) {
    return new Date(Date.parse(iso + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  }
  function people(n) { return n + (n === 1 ? ' student' : ' students'); }
  function classes(n) { return n + (n === 1 ? ' class' : ' classes'); }
  function families(n) { return n + (n === 1 ? ' family is' : ' families are'); }
  function schoolName(id) { return (root.CrmUi && root.CrmUi.school(id) || {}).name || id; }
  function schools(ctx) { return ctx.schools.filter(function (id) { return !ctx.inView || ctx.inView(id); }); }
  function isNinja(id) { return String(id).indexOf('goninja') === 0; }
  function template(id) { return (live.templates || []).filter(function (row) { return row.id === id; })[0] || null; }
  function session(ctx, id) { return (ctx.sessions || []).filter(function (row) { return row.id === id; })[0] || null; }
  function teachers(row) { return ((row.instructors || []).length ? row.instructors : [row.instructor]).filter(Boolean); }
  function daysOf(row) { return (row.weekdays && row.weekdays.length ? row.weekdays : [row.weekday]).map(Number); }
  function reason() { return at.reason === 'Other' ? at.reasonText.trim() : at.reason; }

  function field(label, inner) { return '<label class="cc-field"><span>' + label + '</span>' + inner + '</label>'; }
  function input(esc, id, value, attrs) { return '<input data-sl="' + id + '" value="' + esc(value == null ? '' : value) + '"' + (attrs ? ' ' + attrs : '') + '>'; }
  function select(esc, id, rows, value) {
    return '<select data-sl="' + id + '">' + rows.map(function (row) {
      return '<option value="' + esc(row[0]) + '"' + (String(row[0]) === String(value == null ? '' : value) ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
    }).join('') + '</select>';
  }
  function button(act, label, extra, cls) {
    return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + (extra || '') + (at.busy ? ' disabled' : '') + '>' + label + '</button>';
  }

  /** Real staff at these schools. A name already on the class stays on the list. */
  function teacherRows(schoolIds, current, blank) {
    var names = (live.staff || []).filter(function (row) {
      return !row.locationIds.length || schoolIds.some(function (id) { return row.locationIds.indexOf(id) >= 0; });
    }).map(function (row) { return row.name; });
    if (current && names.indexOf(current) < 0) names.unshift(current);
    return [['', blank]].concat(names.map(function (name) { return [name, name]; }));
  }

  function load(ctx) {
    host = ctx;
    return Promise.all([ctx.api('/v1/schedule/templates'), ctx.api('/v1/schedule/staff'), ctx.api('/v1/schedule/closures'), ctx.api('/v1/schedule/extend')]).then(function (res) {
      live.failed = !(res[0].ok && res[0].body && res[0].body.templates);
      if (!live.failed) live.templates = res[0].body.templates;
      if (res[1].ok && res[1].body && res[1].body.staff) live.staff = res[1].body.staff;
      if (res[2].ok && res[2].body && res[2].body.closures) live.closures = res[2].body.closures;
      // An older server has no such page. The switch is then not drawn.
      live.extend = res[3].ok && res[3].body && res[3].body.schools ? res[3].body : null;
      ctx.render();
    });
  }

  function closureOn(schoolId, iso) {
    return live.closures.filter(function (row) { return row.on === iso && (!row.locationId || row.locationId === schoolId); })[0] || null;
  }

  function panelHtml(ctx) {
    host = ctx;
    var esc = ctx.esc;
    var tool = function (view, act, label) { return '<button type="button" class="chip' + (at.view === view ? ' on' : '') + '" data-act="' + act + '">' + label + '</button>'; };
    var tools = '<div class="chips" aria-label="Class tools">' + tool(at.draft && (at.draft.templateId || at.draft.sessionId) ? 'edit' : 'class', 'sched-new', 'Add a class') + (ctx.mayCancel === false ? '' : tool('cancel', 'sched-exceptions', 'Cancel classes')) + tool('copy', 'sched-copy', 'Copy from school') + '</div>' + backOnHtml(ctx);
    if (at.view === 'class') return tools + formHtml(ctx);
    if (at.view === 'cancel') return tools + cancelHtml(ctx);
    if (at.view === 'copy') return tools + copyHtml(ctx) + (root.CrmTools ? root.CrmTools.copyHtml() : '');
    if (live.templates == null) return tools + '<p class="quiet">' + (live.failed ? 'The class list could not be loaded. Refresh to try again.' : 'Loading classes…') + '</p>';
    var blocks = schools(ctx).map(function (id) {
      var rows = live.templates.filter(function (row) { return row.location_id === id && row.active !== false && (!row.ends_on || row.ends_on >= ctx.asOf); });
      if (!rows.length) return '';
      return '<details' + (schools(ctx).length === 1 ? ' open' : '') + '><summary><strong>' + esc(schoolName(id)) + '</strong> <span class="meta">' + classes(rows.length) + '</span></summary>' + extendHtml(ctx, id, rows) + '<div class="cc-list">' + rows.map(function (row) { return templateRow(ctx, row); }).join('') + '</div></details>';
    }).join('');
    return tools + '<section class="card sched-manager" id="sched-manager"><h2>Weekly classes</h2>' + (blocks || '<p class="quiet">No weekly classes at this school yet.</p>') + '</section>';
  }

  /** "Aug 31, 2027". A last day can be a year away, so the year is always said. */
  function dayAndYear(ctx, iso) { return ctx.rules.prettyDate(iso).replace(/^\w+, /, '') + ', ' + iso.slice(0, 4); }

  function extendOn(id) {
    return !!live.extend && live.extend.available && live.extend.schools.some(function (row) { return row.locationId === id && row.on; });
  }
  /** The switch that keeps this school's weekly classes going, and what it does not cover. */
  function extendHtml(ctx, id, rows) {
    if (!live.extend || !live.extend.available) return '';
    var esc = ctx.esc;
    var on = extendOn(id);
    var ends = rows.filter(function (row) { return row.ends_on; }).map(function (row) { return row.ends_on; }).sort();
    return '<div class="sl-extend"><span><strong id="sl-extend-' + esc(id) + '">Keep classes on the calendar 8 weeks ahead</strong><span class="meta">' +
      (on ? 'On. Every morning the next days are added, and days you canceled stay canceled.' : 'Off. Weekly classes stop when the last added week is over.') + '</span>' +
      (ends.length ? '<span class="meta">' + (ends.length === rows.length ? 'Every class here has a last day' : classes(ends.length) + (ends.length === 1 ? ' has' : ' have') + ' a last day') +
        (ends[0] === ends[ends.length - 1] ? ', ' + esc(dayAndYear(ctx, ends[0])) : ', the first on ' + esc(dayAndYear(ctx, ends[0]))) + '. ' + (ends.length === 1 ? 'It is' : 'They are') + ' never added past it.</span>' : '') + '</span>' +
      (live.extend.mayChange ? '<button type="button" class="pill-toggle' + (on ? ' on' : '') + '" role="switch" aria-checked="' + on + '" aria-labelledby="sl-extend-' + esc(id) + '" data-act="sched-extend" data-school="' + esc(id) + '"' + (at.busy ? ' disabled' : '') + '><span class="pill-knob"></span></button>' : '<span class="meta">Only an owner turns this on or off.</span>') + '</div>';
  }
  /** Why a class is not kept going, while the switch is on. */
  function leftAloneText(row, short) {
    var one = !extendOn(row.location_id) || row.ends_on ? null : live.extend.leftAlone.filter(function (left) { return left.id === row.id; })[0];
    if (!one) return '';
    if (one.why === 'stopped') return 'Not added by itself: it has had no class for two weeks.';
    return (one.days.length ? one.days.map(function (d) { return DAYS[d]; }).join(' and ') + ' not added by itself' : 'Not added by itself') + ': the last ones on the calendar were canceled. To keep it going, put one back' + (short ? ', or add 8 more weeks.' : '.');
  }

  function templateRow(ctx, row) {
    var esc = ctx.esc;
    var through = row.scheduled_through || '';
    var teacher = teachers(row).join(', ') || 'No instructor';
    var short = !row.ends_on && (!through || through < addDays(ctx.asOf, 28));
    return '<div class="cc-row cc-done"><span><strong>' + esc(row.title) + '</strong>' + (isFirst(row) ? ' <span class="badge">First class</span>' : '') + '<span class="meta">' + esc(daysOf(row).map(function (d) { return DAYS[d]; }).join(' ') + ' · ' + ctx.rules.prettyTime(row.start_local) + ' · ' + teacher) + '</span>' +
      '<span class="meta">' + (through ? 'On the calendar through ' + esc(dayAndYear(ctx, through)) : 'Not on the calendar yet') + (row.ends_on ? ' · Last day ' + esc(dayAndYear(ctx, row.ends_on)) : '') + '</span>' +
      (leftAloneText(row, short) ? '<span class="meta sl-left">' + esc(leftAloneText(row, short)) + '</span>' : '') + '</span><span class="sl-acts">' +
      (short ? button('sched-more', 'Add 8 more weeks', ' data-id="' + esc(row.id) + '"', 'textbtn') : '') +
      button('sched-edit-series', 'Edit', ' data-id="' + esc(row.id) + '"', 'textbtn') + '</span></div>';
  }

  function isFirst(row) { return !!row && row.trial_open === true && !isNinja(row.location_id); }
  /** The mark that puts a weekly class on the free class page. Its ages are the two boxes above it. */
  function firstHtml(esc, d) {
    if (d.scope === 'one' || isNinja(d.schools[0])) return '';
    return '<div class="cc-first"><label class="checkline"><input type="checkbox" data-sl="firstOn"' + (d.firstOn ? ' checked' : '') + '>This is a free first class</label>' +
      (d.firstOn ? '<div class="cc-reason">' + field('Class type', select(esc, 'firstProgram', FIRST_TYPES, d.firstProgram)) + '</div>' +
        '<p class="meta">Families see this class online when free class booking is on for this school, with the spots and ages above. The youngest age is needed. A blank oldest age means no top age.</p>' +
        '<p class="meta"><strong>Members will not see or book this class.</strong> Make a separate first class next to the regular one.</p>' : '') + '</div>';
  }
  function saveFirst(ctx, id, d) {
    return post(ctx, '/v1/first-classes/series/' + encodeURIComponent(id), { on: d.firstOn, program: d.firstProgram, ageMin: d.ageMin, ageMax: d.ageMax, membersBooked: d.membersBooked === true }, 'PATCH');
  }

  function formHtml(ctx) {
    var esc = ctx.esc;
    var d = at.draft;
    var editing = Boolean(d.templateId || d.sessionId);
    var oneDay = d.scope === 'one';
    var brandSchools = ctx.schools.map(function (id) {
      return '<label class="checkline"><input type="checkbox" data-sl-school="' + esc(id) + '"' + (d.schools.indexOf(id) >= 0 ? ' checked' : '') + '>' + esc(schoolName(id)) + '</label>';
    }).join('');
    var scope = d.sessionId && d.templateId
      ? '<div class="chips" role="group" aria-label="What to change">' + [['one', 'Only ' + esc(ctx.rules.prettyDate(d.day))], ['future', 'Every class from this day on']].map(function (row) {
        return '<button type="button" class="chip' + (d.scope === row[0] ? ' on' : '') + '" data-act="sched-scope" data-scope="' + row[0] + '">' + row[1] + '</button>';
      }).join('') + '</div>' : '';
    var days = oneDay ? '' : '<div class="chips" role="group" aria-label="Days">' + DAYS.map(function (label, index) {
      return '<button type="button" class="chip' + (d.weekdays.indexOf(index) >= 0 ? ' on' : '') + '" data-act="sched-weekday" data-day="' + index + '">' + label + '</button>';
    }).join('') + '</div>';
    var programs = PROGRAMS.filter(function (row) { return (row[0] === 'goninja') === isNinja(d.schools[0] || ctx.schoolId); });
    return '<section class="card" id="sched-live-form"><h2>' + (editing ? 'Edit class' : 'Add a class') + '</h2>' + scope +
      (editing ? '<p class="meta">' + esc(schoolName(d.schools[0])) + '</p>' : '<fieldset><legend>Schools</legend>' + brandSchools + '</fieldset>') +
      '<div class="cc-reason">' + field('Class name', input(esc, 'title', d.title, 'maxlength="120"')) +
      (oneDay ? '' : field('Program', select(esc, 'program', programs, d.program))) + '</div>' + days +
      '<div class="cc-reason">' + field('Start time', input(esc, 'startLocal', d.startLocal, 'type="time"')) +
      field('Minutes long', input(esc, 'durationMin', d.durationMin, 'inputmode="numeric"')) +
      field(oneDay ? 'Substitute for this day' : 'Instructor', select(esc, oneDay ? 'substitute' : 'instructor', teacherRows(d.schools, oneDay ? d.substitute : d.instructor, oneDay ? 'No substitute' : 'No instructor yet'), oneDay ? d.substitute : d.instructor)) +
      field('Spots', input(esc, 'capacity', d.capacity, 'inputmode="numeric"')) +
      (oneDay ? '' :
        field('Waitlist spots', input(esc, 'waitlistCapacity', d.waitlistCapacity, 'inputmode="numeric"')) +
        field(editing ? 'Change classes from' : 'First day', input(esc, 'from', d.from, 'type="date"')) +
        field('Last day (leave blank to keep going)', input(esc, 'endsOn', d.endsOn, 'type="date"')) +
        field('Youngest age', input(esc, 'ageMin', d.ageMin, 'inputmode="numeric"')) +
        field('Oldest age', input(esc, 'ageMax', d.ageMax, 'inputmode="numeric"')) +
        field('Families can cancel up to this many minutes before', input(esc, 'cancelCutoffMin', d.cancelCutoffMin, 'inputmode="numeric"'))) + '</div>' +
      firstHtml(esc, d) + (!oneDay && d.others.length ? '<p class="meta">Also teaching: ' + esc(d.others.join(', ')) + '</p>' : '') +
      (at.ask === 'first' ? '<div class="card" id="sched-ask" role="alert"><p>' + people(d.inIt) + (d.inIt === 1 ? ' is' : ' are') + ' booked in this class. They keep their spots, but members will not see or book it any more. Make it a free first class?</p>' +
        button('sched-save', at.busy ? 'Saving…' : 'Yes, make it a first class', ' data-sure="1"', 'big primary') + button('sched-ask-no', 'No') + '</div>'
        : button('sched-save', at.busy ? 'Saving…' : 'Save class', '', 'big primary') + button('sched-close', 'Close')) + '</section>';
  }

  /** `compose` is there only for a login that may send messages. */
  function reasonHtml(esc) {
    return '<div class="cc-reason">' + field('Reason families see', select(esc, 'reason', REASONS.concat(['Other']).map(function (row) { return [row, row]; }), at.reason)) +
      (at.reason === 'Other' ? field('Your reason', input(esc, 'reasonText', at.reasonText, 'maxlength="120"')) : '') + '</div>' +
      (host && host.compose ? '<label class="checkline"><input type="checkbox" data-sl="tell"' + (at.tell ? ' checked' : '') + '>Email and text the families who were booked</label>'
        : '<p class="meta">Families are not told by itself. Ask a lead to message whoever was booked.</p>');
  }

  function cancelHtml(ctx) {
    var esc = ctx.esc;
    var day = at.day || ctx.asOf;
    var here = schools(ctx);
    var rows = (ctx.sessions || []).filter(function (row) { return row.date === day && here.indexOf(row.locationId) >= 0; })
      .sort(function (a, b) { return a.time.localeCompare(b.time); });
    var open = rows.filter(function (row) { return row.status !== 'cancelled'; });
    var off = rows.filter(function (row) { return row.status === 'cancelled'; });
    var picked = open.filter(function (row) { return at.picks[row.id]; });
    var line = function (row) {
      return '<strong>' + esc(ctx.rules.prettyTime(row.time) + ' · ' + row.title) + '</strong><span class="meta">' + (here.length > 1 ? esc(schoolName(row.locationId)) + ' · ' : '');
    };
    var list = open.map(function (row) {
      return '<label class="cc-row"><input type="checkbox" data-sl-pick="' + esc(row.id) + '"' + (at.picks[row.id] ? ' checked' : '') + '><span>' + line(row) + esc(people(Number(row.booked) || 0)) + ' booked</span></span></label>';
    }).join('');
    var offList = off.length ? '<div class="cc-cancelled"><div class="cc-cancelled-k">Canceled this day</div>' + off.map(function (row) {
      return '<div class="cc-row cc-done"><span>' + line(row) + esc(row.cancelReason || 'Canceled') + '</span></span>' +
        (day >= ctx.asOf ? button('sched-restore', 'Put back', ' data-id="' + esc(row.id) + '"', 'textbtn') : '') + '</div>';
    }).join('') + '</div>' : '';
    var closing = day < ctx.asOf ? '' : here.map(function (id) {
      if (closureOn(id, day)) {
        return '<div class="cc-row cc-done"><span><strong>' + esc(schoolName(id)) + ' is closed this day</strong><span class="meta">' + esc(closureOn(id, day).reason) + '</span></span>' + button('sched-open-day', 'Open this day', ' data-school="' + esc(id) + '"', 'textbtn') + '</div>';
      }
      var mine = open.filter(function (row) { return row.locationId === id; });
      if (at.ask !== 'close:' + id) return button('sched-close-day', 'Close ' + esc(schoolName(id)) + ' for the day', ' data-school="' + esc(id) + '"', 'textbtn');
      var booked = mine.reduce(function (sum, row) { return sum + (Number(row.booked) || 0); }, 0);
      return '<div class="card"><p>Close ' + esc(schoolName(id)) + ' on ' + esc(ctx.rules.prettyDate(day)) + '? This cancels ' + classes(mine.length) + ' and takes ' + people(booked) + ' off the list.</p>' +
        button('sched-close-day', at.busy ? 'Saving…' : 'Yes, close the day', ' data-school="' + esc(id) + '" data-sure="1"', 'big primary') + button('sched-ask-no', 'No') + '</div>';
    }).join(' ');
    return '<section class="card" id="sched-exceptions"><h2>Cancel classes</h2><div class="cc-daybar">' +
      '<button type="button" class="cc-day-nav" data-act="sched-cancel-step" data-step="-1" aria-label="Previous day">‹</button>' +
      '<label class="cc-day-field"><span>' + esc(ctx.rules.prettyDate(day)) + '</span>' + input(esc, 'day', day, 'type="date"') + '</label>' +
      '<button type="button" class="cc-day-nav" data-act="sched-cancel-step" data-step="1" aria-label="Next day">›</button></div>' +
      '<div class="cc-list">' + (list || (off.length ? '' : '<p class="cc-empty">No classes this day.</p>')) + offList + '</div>' +
      (day < ctx.asOf ? '' : reasonHtml(esc) +
        (open.length ? '<button type="button" class="big primary" data-act="sched-cancel-do"' + (picked.length && !at.busy ? '' : ' disabled') + '>' + (at.busy ? 'Saving…' : picked.length ? 'Cancel ' + classes(picked.length) : 'Pick classes to cancel') + '</button>' : '')) +
      closing + '</section>';
  }

  function copyHtml(ctx) {
    var esc = ctx.esc;
    var c = at.copy;
    var from = c.from || '';
    var options = function (keep) { return [['', 'Pick a school']].concat(ctx.schools.filter(keep).map(function (id) { return [id, schoolName(id)]; })); };
    var rows = (live.templates || []).filter(function (row) { return row.location_id === from && row.active !== false && (!row.ends_on || row.ends_on >= ctx.asOf); });
    var ready = from && c.to;
    return '<section class="card" id="sched-copy"><h2>Copy classes to another school</h2><p class="meta">Adds the same weekly classes, with no instructor yet. A class already there at the same time is skipped.</p>' +
      '<div class="cc-reason">' + field('Copy from', select(esc, 'copyFrom', options(function () { return true; }), from)) +
      field('Copy to', select(esc, 'copyTo', options(function (id) { return id !== from && (!from || isNinja(id) === isNinja(from)); }), c.to)) +
      field('Add classes through', input(esc, 'copyThrough', c.through || addDays(ctx.asOf, WEEKS_AHEAD), 'type="date"')) + '</div>' +
      (ready && rows.length ? '<div class="cc-list">' + rows.map(function (row) {
        return '<div class="cc-row cc-done"><span><strong>' + esc(row.title) + '</strong><span class="meta">' + esc(daysOf(row).map(function (d) { return DAYS[d]; }).join(' ') + ' · ' + ctx.rules.prettyTime(row.start_local)) + '</span></span></div>';
      }).join('') + '</div>' + button('sched-copy-do', at.busy ? 'Copying…' : 'Copy ' + classes(rows.length) + ' to ' + esc(schoolName(c.to)), '', 'big primary') : '<p class="cc-empty">' + (ready ? 'That school has no weekly classes to copy.' : 'Pick both schools.') + '</p>') + '</section>';
  }

  /** The tools on one class, under its roster. */
  function rosterExtra(cls, ctx) {
    host = ctx;
    var esc = ctx.esc;
    var id = ' data-id="' + esc(cls.id) + '"';
    if (cls.status === 'cancelled') {
      return '<div class="card sched-session"><p><strong>Canceled.</strong> ' + esc(cls.cancelReason || '') + '</p>' +
        (cls.date >= ctx.asOf ? (ctx.mayCancel === false ? '' : button('sched-restore', 'Put this class back', id)) + (ctx.compose ? button('sched-tell', 'Tell the families who were booked', id) : '') : '') + '</div>';
    }
    if (cls.date < ctx.asOf) return '<div class="card sched-session"><p class="meta">Instructor: ' + esc(cls.instructor || 'None') + '</p></div>';
    var ask = at.ask === 'cancel:' + cls.id
      ? '<div id="sched-ask"><p>Cancel this class? ' + people(Number(cls.booked) || 0) + ' will be taken off the list.</p>' + reasonHtml(esc) +
        button('sched-cancel-ask', at.busy ? 'Saving…' : 'Yes, cancel this class', id + ' data-sure="1"', 'big primary') + button('sched-ask-no', 'No') + '</div>'
      : ctx.mayCancel === false ? '' : button('sched-cancel-ask', 'Cancel this class', id);
    return '<div class="card sched-session"><p class="meta">Instructor: ' + esc(cls.instructor || 'None') + (cls.substitute ? ' (substitute)' : '') + '</p>' +
      field('Substitute', '<select id="sched-sub">' + teacherRows([cls.locationId], cls.substitute, 'No substitute').map(function (row) {
        return '<option value="' + esc(row[0]) + '"' + (row[0] === (cls.substitute || '') ? ' selected' : '') + '>' + esc(row[1]) + '</option>';
      }).join('') + '</select>') +
      button('sched-sub', 'Save substitute', id) + button('sched-edit-one', 'Edit this class', id) + ask + '</div>';
  }

  function classLine(ctx, row) { return ctx.rules.prettyDate(row.date) + ' · ' + ctx.rules.prettyTime(row.time) + ' · ' + row.title; }

  function newDraft(ctx) {
    var ninja = isNinja(ctx.schoolId);
    return {
      scope: 'future', schools: [ctx.schoolId], title: '', program: ninja ? 'goninja' : 'taekwondo', weekdays: [], startLocal: '16:00', durationMin: 45, instructor: '', others: [],
      capacity: 20, waitlistCapacity: 5, from: ctx.asOf, endsOn: '', ageMin: '', ageMax: '', cancelCutoffMin: 120, firstOn: false, firstProgram: '',
    };
  }

  function draftFrom(row, cls, ctx) {
    return {
      templateId: row ? row.id : '', sessionId: cls ? cls.id : '', day: cls ? cls.date : '', scope: cls ? 'one' : 'future',
      schools: [row ? row.location_id : cls.locationId],
      title: cls ? cls.title : row.title, startLocal: cls ? cls.time : row.start_local, durationMin: cls ? cls.dur : row.duration_min, capacity: cls ? cls.capacity : row.capacity,
      substitute: cls ? cls.substitute || '' : '',
      program: row ? row.program : '', weekdays: row ? daysOf(row) : [], instructor: row ? teachers(row)[0] || '' : '', others: row ? teachers(row).slice(1) : [],
      waitlistCapacity: row ? row.waitlist_capacity : 0, from: cls ? cls.date : ctx.asOf, endsOn: row ? row.ends_on || '' : '',
      ageMin: row ? row.age_min : '', ageMax: row ? row.age_max : '', cancelCutoffMin: row ? row.cancel_cutoff_min : 120,
      firstOn: isFirst(row), firstProgram: (row && row.trial_program) || '',
    };
  }

  /** The form's values on top of what the class already has. A second teacher is kept. */
  function templateBody(d, schoolId) {
    return Object.assign({}, template(d.templateId) || {}, {
      locationId: schoolId, program: d.program, title: d.title, weekdays: d.weekdays, startLocal: d.startLocal, durationMin: d.durationMin,
      capacity: d.capacity, waitlistCapacity: d.waitlistCapacity, instructors: [d.instructor].concat(d.others.filter(function (name) { return name !== d.instructor; })).filter(Boolean),
      ageMin: d.ageMin, ageMax: d.ageMax, cancelCutoffMin: d.cancelCutoffMin, ends_on: d.endsOn || null,
    });
  }

  function said(res, fallback) {
    return (res && res.body && res.body.error && res.body.error.message) || (res && res.offline ? 'No connection. Nothing was saved.' : fallback);
  }

  /** One request at a time. Reloads the calendar after, whatever the answer was. */
  function run(ctx, work) {
    if (at.busy) return true;
    at.busy = true;
    ctx.render();
    work().catch(function () { ctx.toast('bad', 'Something went wrong. Check the calendar, then try again.'); }).then(function () {
      at.busy = false;
      ctx.reloadSessions();
      return load(ctx);
    });
    return true;
  }

  function post(ctx, path, body, method) { return ctx.api(path, { method: method || 'POST', body: body || {} }); }

  /** Tells families about each canceled class in turn. Adds up what the server reports. */
  function tell(ctx, ids) {
    var out = { reached: 0, notReached: 0, failed: 0 };
    return ids.reduce(function (before, id) {
      return before.then(function () { return post(ctx, '/v1/schedule/sessions/' + encodeURIComponent(id) + '/notify'); }).then(function (res) {
        if (!res.ok) { out.failed += 1; return; }
        out.reached += Number(res.body.reached) || 0;
        out.notReached += Number(res.body.notReached) || 0;
      });
    }, Promise.resolve()).then(function () {
      // A free-class family the message reached is off the desk's call list on Today, so that list is read again.
      if (out.reached && ctx.familiesTold) ctx.familiesTold();
      return out;
    });
  }
  function toldText(out) {
    if (out.failed && !out.reached) return ' The families could not be told. Call them.';
    var text = out.reached ? ' Told the families of ' + people(out.reached) + '.' : ' Nobody was told.';
    return text + (out.notReached || out.failed ? ' Some families could not be reached. Call them.' : '');
  }

  function oldTimeText(n) {
    return n ? ' ' + people(n) + (n === 1 ? ' is' : ' are') + ' booked and still ' + (n === 1 ? 'expects' : 'expect') + ' the old time. Let those families know.' : '';
  }
  function leftText(ctx, days) {
    if (!days.length) return '';
    var shown = days.slice(0, 4).map(ctx.rules.prettyDate).join('; ');
    return ' ' + classes(days.length) + ' you changed on ' + (days.length === 1 ? 'its' : 'their') + ' own ' + (days.length === 1 ? 'was' : 'were') + ' left as ' + (days.length === 1 ? 'it was' : 'they were') + ' (' + shown + (days.length > 4 ? '; and ' + (days.length - 4) + ' more' : '') + ').';
  }

  /** Asks once more, before anything is saved, when members are booked in a regular class that is about to get the mark. */
  function saveDraft(ctx) {
    var d = at.draft;
    if (d.scope === 'one' || !d.templateId || !d.firstOn || d.membersBooked || isFirst(template(d.templateId)) || isNinja(d.schools[0])) return saveNow(ctx);
    return ctx.api('/v1/first-classes/series/' + encodeURIComponent(d.templateId)).then(function (res) {
      d.inIt = (res.ok && res.body && Number(res.body.membersBooked)) || 0;
      if (!d.inIt) return saveNow(ctx);
      at.ask = 'first';
    });
  }

  function saveNow(ctx) {
    var d = at.draft;
    if (d.scope === 'one') {
      return post(ctx, '/v1/schedule/sessions/' + encodeURIComponent(d.sessionId), {
        title: d.title, startLocal: d.startLocal, durationMin: Number(d.durationMin), capacity: Number(d.capacity), substitute: d.substitute,
      }, 'PATCH').then(function (res) {
        if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'The class was not saved.')); return; }
        at = fresh();
        ctx.toast('ok', 'Saved for ' + ctx.rules.prettyDate(d.day) + ' only.' + oldTimeText(res.body.oldTime));
      });
    }
    if (d.templateId) {
      return post(ctx, '/v1/schedule/templates/' + encodeURIComponent(d.templateId), Object.assign(templateBody(d, d.schools[0]), { applyTo: 'future', from: d.from }), 'PATCH').then(function (res) {
        if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'The class was not saved.')); return; }
        var made = res.body.sessions || {};
        var was = isFirst(template(d.templateId));
        return (d.firstOn || was ? saveFirst(ctx, d.templateId, d) : Promise.resolve(null)).then(function (first) {
          if (first && !(first.ok && first.body && first.body.ok)) { ctx.toast('bad', 'The class was saved, but not the free first class part. ' + said(first, 'Try again.')); return; }
          at = fresh();
          ctx.toast('ok', 'Saved. ' + (first && was && !d.firstOn && first.body.booked ? families(first.body.booked) + ' booked. They keep their spots. ' : '') + classes((made.changed || 0) + (made.added || 0)) + ' on the calendar updated.' +
            (made.canceled ? ' ' + classes(made.canceled) + ' taken off' + (made.people ? ', and ' + people(made.people) + ' with them.' + (made.oldTime ? '' : ' Let those families know.') : '.') : '') +
            (made.keptLarger ? ' ' + classes(made.keptLarger) + ' kept more spots because students are already booked.' : '') +
            leftText(ctx, made.leftAlone || []) + oldTimeText(made.oldTime));
        });
      });
    }
    var done = [];
    var failed = [];
    var unmarked = [];
    return d.schools.reduce(function (before, schoolId) {
      return before.then(function () {
        return post(ctx, '/v1/schedule/templates', Object.assign(templateBody(d, schoolId), { startsOn: d.from, from: d.from, through: d.endsOn || addDays(d.from, WEEKS_AHEAD) }));
      }).then(function (res) {
        if (res.ok && res.body && res.body.persisted) {
          done.push(schoolId);
          return d.firstOn && !isNinja(schoolId) ? saveFirst(ctx, res.body.id, d).then(function (first) {
            if (!(first.ok && first.body && first.body.ok)) unmarked.push(schoolName(schoolId));
          }) : null;
        }
        else failed.push(schoolName(schoolId) + ': ' + said(res, 'not saved.'));
      });
    }, Promise.resolve()).then(function () {
      if (unmarked.length && !failed.length) { at = fresh(); ctx.toast('bad', 'Added at ' + done.map(schoolName).join(', ') + ', but not marked as a free first class at ' + unmarked.join(', ') + '. Edit the class and mark it again.'); return; }
      if (failed.length) {
        d.schools = d.schools.filter(function (id) { return done.indexOf(id) < 0; });
        ctx.toast('bad', (done.length ? 'Added at ' + done.map(schoolName).join(', ') + '. ' : '') + failed.join(' '));
        return;
      }
      at = fresh();
      ctx.toast('ok', 'Added at ' + done.map(schoolName).join(', ') + '.');
    });
  }

  function cancelMany(ctx, ids) {
    var why = reason();
    var telling = at.tell;
    var done = [];
    var taken = 0;
    var problem = '';
    return ids.reduce(function (before, id) {
      return before.then(function () { return post(ctx, '/v1/schedule/sessions/' + encodeURIComponent(id) + '/cancel', { reason: why }); }).then(function (res) {
        if (res.ok && res.body && res.body.persisted) { done.push(id); taken += Number(res.body.people) || 0; delete at.picks[id]; }
        else problem = said(res, 'A class was not canceled.');
      });
    }, Promise.resolve()).then(function () {
      return telling && done.length ? tell(ctx, done).then(toldText) : '';
    }).then(function (told) {
      at.ask = '';
      ctx.toast(problem ? 'bad' : 'ok', (done.length ? 'Canceled ' + classes(done.length) + '. ' + people(taken) + ' taken off.' + told : '') + (problem ? ' ' + problem : ''));
    });
  }

  /** Families who were told a class was off, now that it is back on. Nothing is sent until staff send it. */
  var backOn = [];
  var STILL_OFF = 'The families were told it was canceled. Tell them it is back on.';
  function backOnHtml(ctx) {
    if (!backOn.length) return '';
    return '<div class="note" role="note" id="sched-back-on"><p>' + STILL_OFF + '</p>' +
      (ctx.compose ? button('sched-back-message', 'Message ' + people(backOn.length)) : '') + button('sched-back-done', 'They know', '', 'textbtn') + '</div>';
  }

  function restoredText(body) {
    if (body.told && body.told.length) backOn = body.told;
    return (body.told && body.told.length ? ' ' + STILL_OFF : '') + (body.rebooked ? ' ' + people(body.rebooked) + ' booked again.' : '') +
      (body.notRebooked && body.notRebooked.length ? (body.limited ? ' No class left on the membership, so not booked: ' : ' No class credits left, so not booked: ') + body.notRebooked.join(', ') + '.' : '');
  }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('sched') !== 0) return false;
    host = ctx;
    var id = el.getAttribute('data-id') || '';
    var schoolId = el.getAttribute('data-school') || '';
    if (act === 'sched-back-done') { backOn = []; ctx.render(); return true; }
    if (act === 'sched-back-message') { ctx.compose({ channel: 'sms', replace: true, recipients: backOn }); return true; }
    if (act === 'sched-new') { at = fresh(); at.view = 'class'; at.draft = newDraft(ctx); ctx.render(); return true; }
    if (act === 'sched-exceptions' && ctx.mayCancel === false) { ctx.toast('bad', 'Only a manager or an owner can cancel a class.'); return true; }
    if (act === 'sched-exceptions') { at = fresh(); at.view = 'cancel'; ctx.render(); return true; }
    if (act === 'sched-copy') { at = fresh(); at.view = 'copy'; ctx.render(); return true; }
    if (act === 'sched-close') { at = fresh(); ctx.render(); return true; }
    if (act === 'sched-ask-no') { at.ask = ''; ctx.render(); return true; }
    if (act === 'sched-scope') { at.draft.scope = el.getAttribute('data-scope'); ctx.render(); return true; }
    if (act === 'sched-weekday') {
      var day = Number(el.getAttribute('data-day'));
      var spot = at.draft.weekdays.indexOf(day);
      if (spot >= 0) at.draft.weekdays.splice(spot, 1); else at.draft.weekdays.push(day);
      ctx.render();
      return true;
    }
    if (act === 'sched-cancel-step') { at.day = addDays(at.day || ctx.asOf, Number(el.getAttribute('data-step'))); at.picks = {}; at.ask = ''; ctx.render(); return true; }
    if (act === 'sched-edit-series' || act === 'sched-edit-one') {
      var cls = act === 'sched-edit-one' ? session(ctx, id) : null;
      at = fresh();
      at.view = 'class';
      at.draft = draftFrom(template(cls ? cls.templateId : id), cls, ctx);
      ctx.ui.classOpen = '';
      // The form is on the Schedule page. From Today, or anywhere else, that page has to open first.
      if (ctx.openSchedule) ctx.openSchedule();
      ctx.render();
      var draft = at.draft;
      // Coming from Today, the weekly classes may not be here yet. Without them the form could only change this one day.
      if (cls && cls.templateId && !draft.templateId) load(ctx).then(function () {
        if (at.draft !== draft || !template(cls.templateId)) return;
        var typed = { title: draft.title, startLocal: draft.startLocal, durationMin: draft.durationMin, capacity: draft.capacity, substitute: draft.substitute };
        at.draft = Object.assign(draftFrom(template(cls.templateId), cls, ctx), typed);
        ctx.render();
      });
      return true;
    }
    if (act === 'sched-save') {
      if (at.draft.scope !== 'one' && !at.draft.weekdays.length) { ctx.toast('bad', 'Pick at least one day of the week.'); return true; }
      if (at.draft.scope !== 'one' && at.draft.firstOn && !isNinja(at.draft.schools[0])) {
        if (!at.draft.firstProgram) { ctx.toast('bad', 'Pick the class type for the free first class.'); return true; }
        if (!String(at.draft.ageMin == null ? '' : at.draft.ageMin).trim()) { ctx.toast('bad', 'Enter the youngest age for the free first class.'); return true; }
      }
      if (!at.draft.schools.length) { ctx.toast('bad', 'Pick a school.'); return true; }
      at.draft.membersBooked = Boolean(el.getAttribute('data-sure'));
      at.ask = '';
      return run(ctx, function () { return saveDraft(ctx); });
    }
    if (act === 'sched-sub') {
      var node = document.getElementById('sched-sub');
      var name = node ? node.value : '';
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/sessions/' + encodeURIComponent(id), { substitute: name }, 'PATCH').then(function (res) {
          if (res.ok && res.body && res.body.persisted) ctx.toast('ok', name ? name + ' is teaching this day.' : 'Substitute removed.');
          else ctx.toast('bad', said(res, 'The substitute was not saved.'));
        });
      });
    }
    if (act === 'sched-cancel-ask') {
      if (!el.getAttribute('data-sure')) { at.ask = 'cancel:' + id; ctx.render(); return true; }
      return run(ctx, function () { return cancelMany(ctx, [id]); });
    }
    if (act === 'sched-cancel-do') {
      return run(ctx, function () { return cancelMany(ctx, Object.keys(at.picks).filter(function (key) { return at.picks[key]; })); });
    }
    if (act === 'sched-restore') {
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/sessions/' + encodeURIComponent(id) + '/restore').then(function (res) {
          if (res.ok && res.body && res.body.persisted) ctx.toast('ok', 'The class is back on.' + restoredText(res.body));
          else ctx.toast('bad', said(res, 'The class was not put back.'));
        });
      });
    }
    if (act === 'sched-tell') {
      return run(ctx, function () { return tell(ctx, [id]).then(function (out) { ctx.toast(out.reached ? 'ok' : 'bad', toldText(out).trim()); }); });
    }
    if (act === 'sched-close-day') {
      if (!el.getAttribute('data-sure')) { at.ask = 'close:' + schoolId; ctx.render(); return true; }
      var on = at.day || ctx.asOf;
      var telling = at.tell;
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/close-day', { locationId: schoolId, on: on, reason: reason() }).then(function (res) {
          if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'The day was not closed.')); return; }
          at.ask = '';
          at.picks = {};
          return (telling ? tell(ctx, res.body.sessions).then(toldText) : Promise.resolve('')).then(function (told) {
            ctx.toast('ok', schoolName(schoolId) + ' is closed ' + ctx.rules.prettyDate(on) + '. ' + classes(res.body.sessions.length) + ' canceled.' + told +
              (res.body.kept.length ? ' Left on, because students are checked in: ' + res.body.kept.join(', ') + '.' : ''));
          });
        });
      });
    }
    if (act === 'sched-open-day') {
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/open-day', { locationId: schoolId, on: at.day || ctx.asOf }).then(function (res) {
          if (res.ok && res.body && res.body.persisted) ctx.toast('ok', 'The day is open. ' + classes(res.body.restored) + ' back on.' + restoredText(res.body));
          else ctx.toast('bad', said(res, 'The day was not opened.'));
        });
      });
    }
    if (act === 'sched-extend') {
      var turnOn = !extendOn(schoolId);
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/extend', { locationId: schoolId, on: turnOn }).then(function (res) {
          if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'This was not changed.')); return; }
          ctx.toast(res.body.failed ? 'bad' : 'ok', !turnOn ? 'Off. Classes already on the calendar stay there.'
            : 'On. ' + (res.body.added ? classes(res.body.added) + ' added to the calendar.' : 'Nothing had to be added today.') + (res.body.failed ? ' ' + classes(res.body.failed) + ' could not be added. They are tried again tomorrow morning.' : ''));
        });
      });
    }
    if (act === 'sched-more') {
      var row = template(id);
      var from = row.scheduled_through && row.scheduled_through >= ctx.asOf ? addDays(row.scheduled_through, 1) : ctx.asOf;
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/templates/' + encodeURIComponent(id) + '/publish', { from: from, through: addDays(from, WEEKS_AHEAD) }).then(function (res) {
          if (res.ok && res.body && res.body.persisted) ctx.toast('ok', 'Added ' + classes(res.body.created) + ' to the calendar.');
          else ctx.toast('bad', said(res, 'Nothing was added.'));
        });
      });
    }
    if (act === 'sched-copy-do') {
      var c = at.copy;
      return run(ctx, function () {
        return post(ctx, '/v1/schedule/copy', { fromLocationId: c.from, toLocationId: c.to, from: ctx.asOf, through: c.through || addDays(ctx.asOf, WEEKS_AHEAD) }).then(function (res) {
          if (!(res.ok && res.body && res.body.persisted)) { ctx.toast('bad', said(res, 'Nothing was copied.')); return; }
          at = fresh();
          ctx.toast('ok', 'Copied ' + classes(res.body.copied) + ' to ' + schoolName(c.to) + '.' + (res.body.skipped ? ' ' + classes(res.body.skipped) + ' already there.' : ''));
        });
      });
    }
    return true;
  }

  // Typed values are kept as they change, so a background refresh never clears the form.
  function changed(event) {
    var el = event.target;
    if (!host || !el || !el.getAttribute) return;
    var key = el.getAttribute('data-sl');
    var pick = el.getAttribute('data-sl-pick');
    var schoolId = el.getAttribute('data-sl-school');
    if (!key && !pick && !schoolId) return;
    var redraw = event.type === 'change';
    if (pick) at.picks[pick] = el.checked;
    else if (schoolId) {
      at.draft.schools = at.draft.schools.filter(function (id) { return id !== schoolId; });
      if (el.checked) at.draft.schools = at.draft.schools.filter(function (id) { return isNinja(id) === isNinja(schoolId); }).concat([schoolId]);
      if (isNinja(at.draft.schools[0]) !== (at.draft.program === 'goninja')) at.draft.program = isNinja(at.draft.schools[0]) ? 'goninja' : 'taekwondo';
    } else if (key === 'tell') { at.tell = el.checked; redraw = false; }
    else if (key === 'reason' || key === 'reasonText') { at[key] = el.value; redraw = redraw && key === 'reason'; }
    else if (key === 'day') { if (!el.value) return; at.day = el.value; at.picks = {}; at.ask = ''; }
    else if (key === 'copyFrom') { at.copy = { from: el.value, to: '', through: at.copy.through }; }
    else if (key === 'copyTo') at.copy.to = el.value;
    else if (key === 'copyThrough') at.copy.through = el.value;
    else if (key === 'firstOn') { at.draft.firstOn = el.checked; at.ask = ''; }
    else { at.draft[key] = el.value; redraw = false; }
    if (redraw) { host.ui.holdScroll = true; host.render(); }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('input', changed);
    document.addEventListener('change', changed);
  }

  root.CrmScheduleLive = {
    load: load, panelHtml: panelHtml, rosterExtra: rosterExtra, handle: handle,
    formOpen: function () { return Boolean(at.view); },
    dayClosed: function (schoolId, iso) { return Boolean(closureOn(schoolId, iso)); },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
