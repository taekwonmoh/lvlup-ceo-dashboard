/* Staff "I have time" plan and weekly points. Sample studio only. Keep in step with crm/src/productivity.ts. */
(function (root) {
  var WEEKLY_TARGET = 500;
  var HIGH_VALUE_WEIGHT = 4;
  var MIN_MINUTES = 5;
  var MAX_MINUTES = 480;
  var QUICK_MINUTES = [10, 20, 30, 60, 90, 120, 180];
  /** Go Ninja does not follow the LVLUP cycles. Its cycle list keeps repeating every 8 weeks from this Monday. */
  var NINJA_ANCHOR = '2026-10-19';
  var NINJA_DAYS = 56;
  var DATA = root.LvlupTaskPoolData;
  if (!DATA || !DATA.tasks) throw new Error('Task pool data did not load.');
  var CATEGORY_WEIGHTS = DATA.categoryWeights;
  var LOG_CATEGORIES = [
    { id: 'booster', label: 'Booster lesson', weightKey: 'booster' },
    { id: 'repair', label: 'Repair / maintenance', weightKey: 'repair' },
    { id: 'outreach', label: 'Outreach', weightKey: 'outreach' },
    { id: 'cleaning', label: 'Cleaning', weightKey: 'cleaning' },
    { id: 'upgrades', label: 'Upgrade conversation', weightKey: 'upgrades' },
    { id: 'social', label: 'Social', weightKey: 'social' },
    { id: 'other', label: 'Other', weightKey: 'other' },
  ];

  var STAFF = [
    { id: 'st-alex', name: 'Alex Moss', role: 'lead', school: 'waunakee', initials: 'AM' },
    { id: 'st-ellis', name: 'Ellis Park', role: 'instructor', school: 'eastmad', initials: 'EP' },
    { id: 'st-rowan', name: 'Rowan Blake', role: 'frontdesk', school: 'verona', initials: 'RB' },
    { id: 'st-harper', name: 'Harper Quinn', role: 'ops', school: 'goninjaW', initials: 'HQ' },
    { id: 'st-micah', name: 'Micah Lane', role: 'frontdesk', school: 'deforest', initials: 'ML' },
  ];

  function priorityFor(weightKey) {
    if (weightKey === 'atRisk' || weightKey === 'upgrades') return 1;
    if (weightKey === 'trial' || weightKey === 'outreach') return 2;
    return 3;
  }

  function hydrate(raw) {
    var weightKey = raw.weightKey || 'other';
    var list = raw.list || 'daily';
    var phase = list === 'weekly' || list === 'monthly' || list === 'cycle' ? list : 'daily';
    return {
      id: raw.id,
      title: raw.title,
      category: raw.category,
      weightKey: weightKey,
      phase: phase,
      list: list,
      minutes: raw.minutes,
      weight: raw.category === 'owner' ? 0 : (CATEGORY_WEIGHTS[weightKey] == null ? CATEGORY_WEIGHTS.other : CATEGORY_WEIGHTS[weightKey]),
      priority: priorityFor(weightKey),
      cadence: raw.cadence,
      roles: raw.roles && raw.roles.length ? raw.roles : null,
      school: raw.school || null,
      brand: raw.brand || null,
      dueOffset: null,
      weekdays: raw.weekdays && raw.weekdays.length ? raw.weekdays : null,
      everyWeeks: raw.everyWeeks || null,
      from: raw.from || null,
      cycleWeek: raw.cycleWeek == null ? null : raw.cycleWeek,
      signal: raw.signal || null,
      ownerKind: raw.ownerKind || null,
      source: raw.source || '',
    };
  }

  var TASKS = DATA.tasks.map(hydrate);

  function addDays(iso, days) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function mondayOf(iso) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    var day = dt.getUTCDay();
    var delta = day === 0 ? -6 : 1 - day;
    dt.setUTCDate(dt.getUTCDate() + delta);
    return dt.toISOString().slice(0, 10);
  }

  function daysBetween(start, end) {
    var a = Date.parse(start + 'T00:00:00Z');
    var b = Date.parse(end + 'T00:00:00Z');
    return Math.round((b - a) / 86400000);
  }

  /** First day of the cycle task list. LVLUP dates come from ui/cycles.js. */
  function cycleStart(iso, brand) {
    if (brand !== 'goninja') return root.CrmCycles.at(iso).startOn;
    var elapsed = daysBetween(NINJA_ANCHOR, iso);
    return addDays(NINJA_ANCHOR, Math.floor(elapsed / NINJA_DAYS) * NINJA_DAYS);
  }

  /** Last day to finish week 1, 2, 3... of the list, or the whole list when week is 0. */
  function cycleDue(iso, week, brand) {
    var start = cycleStart(iso, brand);
    if (week) return addDays(brand === 'goninja' ? start : root.CrmCycles.firstMonday(start), week * 7 - 1);
    var next = brand === 'goninja' ? null : root.CrmCycles.at(iso).nextStartOn;
    return next ? addDays(next, -1) : addDays(start, NINJA_DAYS - 1);
  }

  function monthEnd(iso) {
    var parts = String(iso).split('-').map(Number);
    var last = new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
    return String(iso).slice(0, 8) + String(last).padStart(2, '0');
  }

  function weekdayOf(iso) {
    return new Date(iso + 'T12:00:00Z').getUTCDay();
  }

  function cycleWeekIndex(iso, brand) {
    if (brand !== 'goninja') return root.CrmCycles.at(iso).week;
    return Math.floor(daysBetween(cycleStart(iso, brand), iso) / 7) + 1;
  }

  function brandOf(school) {
    return String(school).indexOf('goninja') === 0 ? 'goninja' : 'lvlup';
  }

  function dueDate(task, onDate) {
    if (task.cadence === 'once') return addDays(onDate, task.dueOffset == null ? 0 : task.dueOffset);
    if (task.cadence === 'daily') return onDate;
    if (task.cadence === 'weekly') {
      if (task.weightKey === 'cleaning') return mondayOf(onDate);
      return addDays(mondayOf(onDate), 6);
    }
    if (task.cadence === 'monthly') return monthEnd(onDate);
    return cycleDue(onDate, task.cycleWeek || 0, task.brand);
  }

  function periodKey(task, onDate) {
    if (task.cadence === 'once') return 'once';
    if (task.cadence === 'daily') return onDate;
    if (task.cadence === 'weekly') return mondayOf(onDate);
    if (task.cadence === 'monthly') return String(onDate).slice(0, 7);
    var start = cycleStart(onDate, task.brand);
    var week = task.cycleWeek || 0;
    return week ? start + ':w' + week : start;
  }

  function scheduledOn(task, onDate) {
    if (task.weekdays && task.weekdays.length && task.weekdays.indexOf(weekdayOf(onDate)) < 0) return false;
    if (task.everyWeeks) {
      var from = task.from || '2026-11-09';
      var weeks = Math.floor(daysBetween(mondayOf(from), mondayOf(onDate)) / 7);
      if (weeks < 0 || weeks % task.everyWeeks !== 0) return false;
    }
    if (task.cadence === 'cycle' && task.cycleWeek) return task.cycleWeek <= cycleWeekIndex(onDate, task.brand);
    return true;
  }

  function claimKey(staffId, taskId, period) {
    return staffId + '|' + taskId + '|' + period;
  }

  function skipKey(task, onDate) {
    return task.id + '|' + periodKey(task, onDate);
  }

  function bandOf(due, onDate) {
    if (due < onDate) return 'overdue';
    if (due === onDate) return 'due_today';
    return 'later';
  }

  function valuePerMinute(task) {
    if (!task.minutes) return 0;
    return Math.round((task.weight * 1000) / task.minutes);
  }

  function taskVisible(task, role, school) {
    if (task.category === 'owner') return false;
    if (task.brand && task.brand !== brandOf(school)) return false;
    if (task.school && task.school !== school) return false;
    if (role === 'admin' || role === 'ops') return true;
    if (task.roles && task.roles.length && task.roles.indexOf(role) < 0) return false;
    return true;
  }

  function taskWeight(task) {
    if (typeof task.weight === 'number') return task.weight;
    if (task.weightKey && CATEGORY_WEIGHTS[task.weightKey] != null) return CATEGORY_WEIGHTS[task.weightKey];
    return CATEGORY_WEIGHTS.other;
  }

  function urgencyOf(task, onDate, due) {
    var when = due || dueDate(task, onDate);
    var late = daysBetween(when, onDate);
    var urgency = 1;
    if (late > 0 && task.weightKey === 'cleaning') urgency = 4 + Math.min(late, 6) * 2;
    else if (late > 0) urgency = 3 + Math.min(late, 8);
    else if (late === 0) urgency = 3;
    if (task.signal === 'at-risk') urgency += 3;
    else if (task.signal === 'trial') urgency += 2;
    return urgency;
  }

  function reasonForTask(task, due, onDate) {
    var late = daysBetween(due, onDate);
    var bits = [];
    if (late > 0) bits.push(late === 1 ? 'overdue 1 day' : 'overdue ' + late + ' days');
    else if (late === 0) bits.push('due today');
    if (task.signal === 'at-risk') bits.push('at risk');
    else if (task.signal === 'trial') bits.push('trial follow-up');
    if (task.weightKey === 'upgrades') bits.push('upgrade');
    if (task.weightKey === 'cleaning' && late > 0) bits.push('cleaning');
    if (!bits.length) bits.push('fits the time');
    return bits.join(' · ');
  }

  function categoryLabel(category) {
    if (category === 'outreach') return 'Outreach';
    if (category === 'cleaning') return 'Cleaning';
    if (category === 'upgrades') return 'Upgrades';
    if (category === 'social') return 'Social';
    if (category === 'owner') return 'Owner / Grok Bot';
    return 'Other';
  }

  function scoreLog(weightKey, minutes) {
    var weight = CATEGORY_WEIGHTS[weightKey] == null ? CATEGORY_WEIGHTS.other : CATEGORY_WEIGHTS[weightKey];
    var mins = Math.max(0, Math.round(Number(minutes) || 0));
    return { points: mins * weight, weight: weight, minutes: mins };
  }

  function logPointsBetween(logs, staffId, start, end) {
    return (logs || []).reduce(function (sum, row) {
      if (!row || row.staffId !== staffId || row.status === 'rejected') return sum;
      if (row.onDate < start || row.onDate > end) return sum;
      return sum + (Number(row.points) || 0);
    }, 0);
  }

  function minuteLabel(mins) {
    if (mins === 60) return '1 hour';
    if (mins === 120) return '2 hours';
    if (mins === 180) return '3 hours';
    return mins + ' min';
  }

  function windowPhrase(mins) {
    if (mins === 60) return '1 hour';
    if (mins === 120) return '2 hours';
    if (mins === 180) return '3 hours';
    return mins + ' minutes';
  }

  function clampMinutes(value) {
    var text = String(value == null ? '' : value).trim();
    if (!/^\d{1,3}$/.test(text)) return null;
    var n = Number(text);
    if (n < MIN_MINUTES || n > MAX_MINUTES) return null;
    return n;
  }

  function scorePoints(task, onDate, due) {
    var base = Math.round(task.minutes * task.weight);
    if (!due) return { points: Math.max(0, base), timing: 'open', base: base };
    if (onDate <= due) return { points: Math.max(0, Math.round((base * 6) / 5)), timing: 'on_time', base: base };
    return { points: Math.max(0, Math.round((base * 9) / 10)), timing: 'overdue', base: base };
  }

  function recommend(input) {
    var minutes = Math.max(0, Math.floor(input.minutes));
    var skip = {};
    (input.skip || []).forEach(function (key) { skip[key] = true; });
    var eligible = input.tasks.filter(function (task) {
      if (!taskVisible(task, input.role, input.school)) return false;
      if (!scheduledOn(task, input.onDate)) return false;
      if (task.minutes <= 0 || task.minutes > minutes) return false;
      if (skip[skipKey(task, input.onDate)]) return false;
      return true;
    }).map(function (task) {
      var due = dueDate(task, input.onDate);
      var weight = taskWeight(task);
      var urgency = urgencyOf(task, input.onDate, due);
      var rank = task.minutes ? (urgency * weight) / task.minutes : 0;
      return { task: task, due: due, weight: weight, urgency: urgency, rank: rank, band: bandOf(due, input.onDate) };
    });
    eligible.sort(function (a, b) {
      if (b.rank !== a.rank) return b.rank - a.rank;
      var impactA = a.urgency * a.weight;
      var impactB = b.urgency * b.weight;
      if (impactB !== impactA) return impactB - impactA;
      if (a.task.id < b.task.id) return -1;
      if (a.task.id > b.task.id) return 1;
      return 0;
    });
    var left = minutes;
    var chosen = [];
    eligible.forEach(function (row) {
      if (row.task.minutes <= left) {
        chosen.push(row);
        left -= row.task.minutes;
      }
    });
    var tasks = chosen.map(function (row) {
      var scored = scorePoints({ minutes: row.task.minutes, weight: row.weight }, input.onDate, row.due);
      return {
        id: row.task.id,
        title: row.task.title,
        category: row.task.category || 'other',
        weightKey: row.task.weightKey || 'other',
        minutes: row.task.minutes,
        weight: row.weight,
        priority: row.task.priority,
        urgency: row.urgency,
        rank: Math.round(row.rank * 1000),
        vpm: valuePerMinute({ weight: row.weight, minutes: row.task.minutes }),
        due: row.due,
        band: row.band,
        reason: reasonForTask(row.task, row.due, input.onDate),
        points: scored.points,
      };
    });
    var planned = tasks.reduce(function (sum, row) { return sum + row.minutes; }, 0);
    return { minutes: minutes, planned: planned, tasks: tasks };
  }

  function award(input) {
    var due = dueDate(input.task, input.onDate);
    var period = periodKey(input.task, input.onDate);
    var key = claimKey(input.staffId, input.task.id, period);
    var scored = scorePoints(input.task, input.onDate, due);
    if (input.claims && input.claims[key]) {
      return { points: 0, repeat: true, claimKey: key, timing: scored.timing, periodKey: period, due: due, base: scored.base };
    }
    return { points: scored.points, repeat: false, claimKey: key, timing: scored.timing, periodKey: period, due: due, base: scored.base };
  }

  function dailyScore(awards, staffId, onDate) {
    return awards.reduce(function (sum, row) {
      return row.staffId === staffId && row.onDate === onDate ? sum + row.points : sum;
    }, 0);
  }

  function weeklyScore(awards, staffId, weekStart) {
    var end = addDays(weekStart, 6);
    return awards.reduce(function (sum, row) {
      if (row.staffId !== staffId) return sum;
      if (row.onDate < weekStart || row.onDate > end) return sum;
      return sum + row.points;
    }, 0);
  }

  function paceLabel(points, target) {
    var goal = target || WEEKLY_TARGET;
    if (points >= goal) return 'Target met';
    if (points <= 0) return 'Fresh start';
    if (points / goal >= 0.4) return 'On the way';
    return 'Building';
  }

  function encouragement(points, target) {
    var goal = target || WEEKLY_TARGET;
    if (points <= 0) return 'A fresh start. A few minutes still counts.';
    if (points >= goal) return 'Target met. Extra work still adds to the week.';
    if (points / goal >= 0.75) return 'Almost there. This week is in good shape.';
    if (points / goal >= 0.4) return 'On the way. Every check adds to the week.';
    return 'Nice start. The week builds from here.';
  }

  function weekHistory(awards, staffId, onDate, weeks) {
    var count = weeks || 4;
    var start = mondayOf(onDate);
    var rows = [];
    var i;
    for (i = count - 1; i >= 0; i--) {
      var weekStart = addDays(start, -7 * i);
      var points = weeklyScore(awards, staffId, weekStart);
      rows.push({ weekStart: weekStart, points: points, target: WEEKLY_TARGET, label: paceLabel(points) });
    }
    return rows;
  }

  function managerWeek(staff, awards, onDate) {
    var week = mondayOf(onDate);
    return staff.map(function (person) {
      var points = weeklyScore(awards, person.id, week);
      var todayPts = dailyScore(awards, person.id, onDate);
      var pct = Math.max(0, Math.min(100, Math.round((points / WEEKLY_TARGET) * 100)));
      return {
        id: person.id,
        name: person.name,
        role: person.role,
        school: person.school,
        initials: person.initials,
        points: points,
        today: todayPts,
        pct: pct,
        label: paceLabel(points),
      };
    }).sort(function (a, b) {
      if (b.points !== a.points) return b.points - a.points;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });
  }

  function taskById(id) {
    var found = TASKS.filter(function (task) { return task.id === id; })[0];
    return found || null;
  }

  function staffById(id) {
    var found = STAFF.filter(function (person) { return person.id === id; })[0];
    return found || null;
  }

  function extraTask(row) {
    var list = row.phase === 'weekly' || row.phase === 'monthly' || row.phase === 'cycle' ? row.phase : 'daily';
    var phase = list === 'weekly' || list === 'monthly' || list === 'cycle' ? list : 'daily';
    return {
      id: row.id,
      title: row.title,
      category: 'other',
      weightKey: 'other',
      phase: phase,
      list: list,
      minutes: 15,
      weight: CATEGORY_WEIGHTS.other,
      priority: 3,
      cadence: phase,
      roles: null,
      school: row.locationId || null,
      brand: null,
      dueOffset: null,
      weekdays: null,
      everyWeeks: null,
      from: null,
      cycleWeek: null,
      signal: null,
      ownerKind: null,
      source: 'Added on this desk',
    };
  }

  function fillDays(out, staffId, taskIds, week, days, today) {
    var monday = addDays(mondayOf(today), week * 7);
    days.forEach(function (day) {
      var onDate = addDays(monday, day);
      if (onDate > today) return;
      taskIds.forEach(function (taskId) {
        out.push({ staffId: staffId, taskId: taskId, onDate: onDate });
      });
    });
  }

  function seedAwards(today) {
    var specs = [];
    var alexCore = ['opening', 'stoplight', 'ph_floor'];
    fillDays(specs, 'st-alex', ['opening', 'ph_floor'], -3, [0, 1, 2], today);
    fillDays(specs, 'st-alex', ['bday_report'], -3, [2], today);
    fillDays(specs, 'st-alex', alexCore, -2, [0, 1, 2, 3, 4], today);
    fillDays(specs, 'st-alex', ['ad_invites', 'mop_mats'], -2, [2], today);
    fillDays(specs, 'st-alex', ['opening', 'ph_floor'], -1, [0, 1, 2], today);
    fillDays(specs, 'st-alex', ['social_plan'], -1, [2], today);
    fillDays(specs, 'st-alex', ['opening', 'stoplight', 'ph_floor'], 0, [0], today);
    fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -3, [0, 1], today);
    fillDays(specs, 'st-ellis', ['lvlup_garbage'], -3, [1], today);
    fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -2, [0, 1, 2, 3], today);
    fillDays(specs, 'st-ellis', ['mop_mats'], -2, [2], today);
    fillDays(specs, 'st-ellis', ['opening', 'ph_floor', 'closing'], -1, [0, 1], today);
    fillDays(specs, 'st-ellis', ['opening', 'ph_floor'], 0, [0], today);
    fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -3, [0, 1], today);
    fillDays(specs, 'st-rowan', ['bday_report'], -3, [1], today);
    fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -2, [0, 1, 2], today);
    fillDays(specs, 'st-rowan', ['bday_report'], -2, [1], today);
    fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], -1, [0, 1], today);
    fillDays(specs, 'st-rowan', ['fd_messages', 'fd_lobby'], 0, [0], today);
    fillDays(specs, 'st-harper', ['gn_opening', 'gn_floor'], -3, [0, 1], today);
    fillDays(specs, 'st-harper', ['m_mop_mats'], -3, [1], today);
    fillDays(specs, 'st-harper', ['gn_opening', 'gn_floor'], -2, [0, 1, 2], today);
    fillDays(specs, 'st-harper', ['gn_signage'], -2, [1], today);
    fillDays(specs, 'st-harper', ['gn_opening', 'gn_closing'], -1, [0], today);
    fillDays(specs, 'st-harper', ['gn_opening'], 0, [0], today);
    fillDays(specs, 'st-micah', ['fd_messages', 'fd_lobby'], -3, [0], today);
    fillDays(specs, 'st-micah', ['fd_messages'], -2, [0, 2], today);
    fillDays(specs, 'st-micah', ['fd_lobby'], -1, [1], today);
    fillDays(specs, 'st-micah', ['fd_messages'], 0, [0], today);
    var byId = {};
    TASKS.forEach(function (task) { byId[task.id] = task; });
    var claims = {};
    var awards = [];
    specs.forEach(function (spec) {
      var task = byId[spec.taskId];
      if (!task) return;
      var result = award({ task: task, staffId: spec.staffId, onDate: spec.onDate, claims: claims });
      if (result.repeat || result.points <= 0) return;
      claims[result.claimKey] = { points: result.points, timing: result.timing, onDate: spec.onDate };
      awards.push({
        staffId: spec.staffId,
        taskId: spec.taskId,
        periodKey: result.periodKey,
        onDate: spec.onDate,
        points: result.points,
        timing: result.timing,
      });
    });
    return awards;
  }

  function freshState(today) {
    var awards = seedAwards(today);
    var claims = {};
    awards.forEach(function (row) {
      claims[claimKey(row.staffId, row.taskId, row.periodKey)] = {
        points: row.points,
        timing: row.timing,
        onDate: row.onDate,
      };
    });
    return { v: 1, staffId: 'st-alex', minutes: 90, minutesTouched: false, awards: awards, claims: claims, customTasks: [], logs: [] };
  }

  function roleLabel(role) {
    if (role === 'lead') return 'School lead';
    if (role === 'ops') return 'Ops';
    if (role === 'instructor') return 'Instructor';
    if (role === 'frontdesk') return 'Front desk';
    if (role === 'admin') return 'Admin';
    return role;
  }

  function seesTeam(role) {
    return role === 'admin' || role === 'lead' || role === 'ops';
  }

  function estimateLabel(task) {
    if (!task) return '';
    return task.minutes + ' min · value ' + task.weight;
  }

  function skipFor(state, staffId) {
    var prefix = staffId + '|';
    return Object.keys(state.claims || {}).filter(function (key) {
      return key.indexOf(prefix) === 0;
    }).map(function (key) { return key.slice(prefix.length); });
  }

  function shortDate(iso) {
    var parts = String(iso).split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    try {
      return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
    } catch (err) { return iso; }
  }

  function reasonClass(reason) {
    if (String(reason).indexOf('overdue') === 0) return 'prod-reason overdue';
    if (reason === 'high value') return 'prod-reason high';
    return 'prod-reason';
  }

  function panelHtml(ctx) {
    var esc = ctx.esc;
    var state = ctx.state;
    var today = ctx.today;
    var school = ctx.school;
    var schoolName = ctx.schoolName;
    var person = staffById(state.staffId) || STAFF[0];
    var tasks = TASKS.concat(state.customTasks || []);
    var plan = recommend({
      tasks: tasks,
      role: person.role,
      school: school,
      minutes: state.minutes,
      onDate: today,
      skip: skipFor(state, person.id),
    });
    var weekStart = mondayOf(today);
    var todayPts = dailyScore(state.awards || [], person.id, today) + logPointsBetween(state.logs, person.id, today, today);
    var weekPts = weeklyScore(state.awards || [], person.id, weekStart) + logPointsBetween(state.logs, person.id, weekStart, addDays(weekStart, 6));
    var pct = Math.max(0, Math.min(100, Math.round((weekPts / WEEKLY_TARGET) * 100)));
    var picks = QUICK_MINUTES.map(function (mins) {
      var on = state.minutes === mins;
      return '<button type="button" class="time-pick' + (on ? ' on' : '') + '" data-act="time-pick" data-min="' + mins + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(minuteLabel(mins)) + '</button>';
    }).join('');
    var options = STAFF.map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (row.id === person.id ? ' selected' : '') + '>' + esc(row.name) + '</option>';
    }).join('');
    var phrase = windowPhrase(state.minutes);
    var shiftBtn = ctx.shiftMinutes ? '<button type="button" class="time-pick' + (!state.minutesTouched ? ' on' : '') + '" data-act="time-shift">Shift · ' + esc(minuteLabel(ctx.shiftMinutes)) + '</button>' : '';
    var list = plan.tasks.length ? plan.tasks.map(function (row) {
      return '<button type="button" class="rowbtn task-row prod-task" data-act="task-toggle" data-id="' + esc(row.id) + '">' +
        '<span class="box" aria-hidden="true"></span><span><strong>' + esc(row.title) + '</strong>' +
        '<span class="cat-chip cat-' + esc(row.category || 'other') + '">' + esc(categoryLabel(row.category)) + '</span> ' +
        '<span class="meta">' + row.minutes + ' min · +' + row.points + ' pts</span> ' +
        '<span class="' + reasonClass(row.reason) + '">' + esc(row.reason) + '</span></span></button>';
    }).join('') : '<p class="quiet">Nothing on this list fits ' + esc(phrase) + '. Try a longer block.</p>';
    var open = Math.max(0, plan.minutes - plan.planned);
    var history = weekHistory(state.awards || [], person.id, today).map(function (row) {
      var points = row.points + logPointsBetween(state.logs, person.id, row.weekStart, addDays(row.weekStart, 6));
      var name = row.weekStart === mondayOf(today) ? 'This week' : 'Week of ' + shortDate(row.weekStart);
      var width = Math.max(0, Math.min(100, Math.round((points / row.target) * 100)));
      var label = paceLabel(points);
      return '<div class="prod-week"><div class="prod-week-top"><span>' + esc(name) + '</span><span class="prod-pts">' + points + ' pts</span><span class="prod-pace">' + esc(label) + '</span></div><div class="bar" aria-hidden="true"><span style="width:' + width + '%"></span></div></div>';
    }).join('');
    var team = '';
    if (seesTeam(person.role)) {
      var rows = managerWeek(STAFF, state.awards || [], today).map(function (row) {
        var points = row.points + logPointsBetween(state.logs, row.id, weekStart, addDays(weekStart, 6));
        var pct = Math.max(0, Math.min(100, Math.round((points / WEEKLY_TARGET) * 100)));
        var label = paceLabel(points);
        var mine = row.id === person.id ? ' mine' : '';
        return '<div class="prod-person' + mine + '"><div class="prod-person-top"><strong>' + esc(row.name) + '</strong><span class="prod-pace">' + esc(label) + '</span></div>' +
          '<div class="meta">' + esc(roleLabel(row.role) + ' · ' + schoolName(row.school)) + ' · ' + points + ' pts this week</div>' +
          '<div class="bar" aria-hidden="true"><span style="width:' + pct + '%"></span></div></div>';
      }).join('');
      team = '<h3>How the week is going</h3><p class="meta">A look at the sample team, so a lead can coach the week.</p>' + rows;
    }
    return '<div class="prod-grid">' +
      '<section class="card prod-card" id="have-time">' +
      '<p class="prod-kicker">I have time</p>' +
      '<h2>What should I do?</h2>' +
      '<label>Working as<select id="prod-staff">' + options + '</select></label>' +
      '<p class="meta">' + esc(person.name) + ' · ' + esc(roleLabel(person.role)) + ' · ' + esc(schoolName(school)) + '</p>' +
      (ctx.hint ? '<p class="meta" id="shift-time-note">' + esc(ctx.hint) + '</p>' : '') +
      '<div class="time-picks" role="group" aria-label="How long do you have">' + shiftBtn + picks + '</div>' +
      '<div class="time-custom"><label>Custom minutes<input id="time-custom" inputmode="numeric" placeholder="45" autocomplete="off"></label>' +
      '<button type="button" class="big" data-act="time-custom">Use</button></div>' +
      '<h3>Best use of ' + esc(phrase) + '</h3>' +
      '<p class="meta">' + plan.planned + ' of ' + plan.minutes + ' minutes' + (open ? ' · ' + open + ' still open' : '') + '</p>' +
      list +
      '</section>' +
      '<section class="card prod-score" id="week-score">' +
      '<p class="prod-kicker">This week</p>' +
      '<div class="prod-now"><div><span>Today</span><strong>' + todayPts + '</strong></div>' +
      '<div><span>This week</span><strong>' + weekPts + '</strong><em>of ' + WEEKLY_TARGET + '</em></div></div>' +
      '<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="' + WEEKLY_TARGET + '" aria-valuenow="' + weekPts + '" aria-label="Weekly points"><span style="width:' + pct + '%"></span></div>' +
      '<p class="prod-note">' + esc(encouragement(weekPts)) + '</p>' +
      '<h3>Last 4 weeks</h3>' + history + team +
      '<p class="meta">Sample team on this device. Points stay in this browser.</p>' +
      '</section></div>';
  }

  root.CrmProductivity = {
    WEEKLY_TARGET: WEEKLY_TARGET,
    HIGH_VALUE_WEIGHT: HIGH_VALUE_WEIGHT,
    MIN_MINUTES: MIN_MINUTES,
    MAX_MINUTES: MAX_MINUTES,
    QUICK_MINUTES: QUICK_MINUTES,
    CATEGORY_WEIGHTS: CATEGORY_WEIGHTS,
    LOG_CATEGORIES: LOG_CATEGORIES,
    STAFF: STAFF,
    TASKS: TASKS,
    addDays: addDays,
    mondayOf: mondayOf,
    dueDate: dueDate,
    periodKey: periodKey,
    claimKey: claimKey,
    skipKey: skipKey,
    bandOf: bandOf,
    valuePerMinute: valuePerMinute,
    taskVisible: taskVisible,
    scheduledOn: scheduledOn,
    cycleWeekIndex: cycleWeekIndex,
    brandOf: brandOf,
    reasonForTask: reasonForTask,
    categoryLabel: categoryLabel,
    scoreLog: scoreLog,
    logPointsBetween: logPointsBetween,
    minuteLabel: minuteLabel,
    clampMinutes: clampMinutes,
    recommend: recommend,
    scorePoints: scorePoints,
    award: award,
    dailyScore: dailyScore,
    weeklyScore: weeklyScore,
    paceLabel: paceLabel,
    encouragement: encouragement,
    weekHistory: weekHistory,
    managerWeek: managerWeek,
    taskById: taskById,
    staffById: staffById,
    extraTask: extraTask,
    seedAwards: seedAwards,
    freshState: freshState,
    roleLabel: roleLabel,
    seesTeam: seesTeam,
    estimateLabel: estimateLabel,
    skipFor: skipFor,
    panelHtml: panelHtml,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
