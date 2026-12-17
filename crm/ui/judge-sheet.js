/**
 * Touch score sheet for belt testing. Classic script (staff preview) and a
 * plain object on globalThis so tests can load it. No network of its own.
 */
(function (root) {
  var QUEUE_KEY = 'lvlupJudgeSheetQueueV1';
  var AWARDS = [
    { key: 'form', field: 'topForm', label: 'Top Traditional Form' },
    { key: 'weapons', field: 'topWeapons', label: 'Top Weapons' },
    { key: 'sparring', field: 'topSparring', label: 'Top Sparring' },
    { key: 'attitude', field: 'topAttitude', label: 'Top Black Belt Attitude' },
  ];
  var OUTCOMES = [
    { status: 'registered', label: 'Registered' },
    { status: 'passed', label: 'Passed' },
    { status: 'not_passed', label: 'Not passed' },
    { status: 'no_show', label: 'No show' },
  ];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function clone(model) {
    return JSON.parse(JSON.stringify(model));
  }

  function storage() {
    try {
      if (root.localStorage) return root.localStorage;
    } catch (err) { /* private mode */ }
    return null;
  }

  function readQueue() {
    var bag = storage();
    if (!bag) return [];
    try {
      var rows = JSON.parse(bag.getItem(QUEUE_KEY) || '[]');
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      return [];
    }
  }

  function writeQueue(rows) {
    var bag = storage();
    if (!bag) return;
    try { bag.setItem(QUEUE_KEY, JSON.stringify((rows || []).slice(-80))); } catch (err) { /* full */ }
  }

  function enqueue(item) {
    var rows = readQueue().filter(function (row) { return row.key !== item.key; });
    rows.push(item);
    writeQueue(rows);
    return rows.length;
  }

  function totalOf(form, weapons, spar) {
    var complete = form != null && weapons != null && spar != null;
    return { total: (form || 0) + (weapons || 0) + (spar || 0), complete: complete };
  }

  function rowById(model, id) {
    return (model.sheet.roster || []).filter(function (row) { return row.id === id; })[0] || null;
  }

  function minePatch(row) {
    var live = totalOf(row.mine.form, row.mine.weapons, row.mine.spar);
    row.mine.total = live.total;
    row.mine.complete = live.complete;
  }

  function winnersFor(model, award) {
    var group = model.filter || '';
    return (model.sheet.winners || []).filter(function (row) {
      return row.award === award && (row.rankGroup || '') === group;
    });
  }

  function visibleRoster(model) {
    var group = model.filter || '';
    return (model.sheet.roster || []).filter(function (row) {
      return !group || row.rankGroup === group;
    });
  }

  function sampleSheet() {
    function mine(extra) {
      return Object.assign({
        form: null, weapons: null, spar: null, total: 0, complete: false,
        topForm: false, topWeapons: false, topSparring: false, topAttitude: false, note: '',
      }, extra || {});
    }
    function color(id, name, age, rankName, rankGroup, belt, next, status, picks) {
      return {
        id: id, memberId: id, name: name, age: age, missingDob: age == null,
        rankName: rankName, rankGroup: rankGroup, rankGroupLabel: rankName, beltColor: belt,
        nextRank: next, blackBelt: false, sheet: 'color', passMark: null,
        status: status || 'registered', promoted: false,
        mine: mine(picks), judges: null, average: null, official: null,
      };
    }
    var ada = color('r-ada', 'Ada Nguyen', 6, 'White', 'songahm.white', '#f1f5f9', 'Orange', 'registered', { topForm: true });
    var ben = color('r-ben', 'Ben Ortiz', 9, 'White', 'songahm.white', '#f1f5f9', 'Orange', 'registered', {});
    var cy = color('r-cy', 'Cy Park', 8, 'Yellow', 'songahm.yellow', '#facc15', 'Camo - Recommended', 'passed', { topWeapons: true });
    var noa = color('r-noa', 'Noa Kim', null, 'Yellow', 'songahm.yellow', '#facc15', 'Camo - Recommended', 'registered', {});
    function rubric(id, name, age, rankName, rankGroup, belt, next, pass, mineScore, judges, average, official) {
      var live = totalOf(mineScore.form, mineScore.weapons, mineScore.spar);
      return {
        id: id, memberId: id, name: name, age: age, missingDob: false,
        rankName: rankName, rankGroup: rankGroup, rankGroupLabel: rankName, beltColor: belt,
        nextRank: next, blackBelt: true, sheet: 'rubric', passMark: pass,
        status: 'registered', promoted: false,
        mine: mine(Object.assign({}, mineScore, { total: live.total, complete: live.complete })),
        judges: judges, average: average, official: official,
      };
    }
    var remy = rubric(
      'r-remy', 'Remy Cole', 13, 'Red / Black', 'songahm.red_black', '#dc2626', '1st Degree Black Belt', 7,
      { form: 4, weapons: 2, spar: 2, topSparring: true, topAttitude: true },
      [
        { label: 'You', form: 4, weapons: 2, spar: 2, total: 8, complete: true, topForm: false, topWeapons: false, topSparring: true, topAttitude: true, note: '' },
        { label: 'Judge 2', form: 2, weapons: 2, spar: 4, total: 8, complete: true, topForm: true, topWeapons: false, topSparring: false, topAttitude: false, note: 'Strong kick' },
      ],
      { form: 3, weapons: 2, spar: 3, total: 8 },
      { form: 3, weapons: 2, spar: 3, total: 8, mode: 'average', passed: true },
    );
    var sloane = rubric(
      'r-sloane', 'Sloane Peck', 16, '1st Degree Black Belt', 'songahm.bb1', '#141414', '2nd Degree Black Belt', 8,
      { form: 4, weapons: 2, spar: 3, topAttitude: true },
      [
        { label: 'You', form: 4, weapons: 2, spar: 3, total: 9, complete: true, topForm: false, topWeapons: false, topSparring: false, topAttitude: true, note: '' },
        { label: 'Judge 2', form: 4, weapons: 1, spar: 3, total: 8, complete: true, topForm: false, topWeapons: false, topSparring: true, topAttitude: true, note: '' },
      ],
      { form: 4, weapons: 2, spar: 3, total: 9 },
      null,
    );
    return {
      event: { id: 'sample', name: 'Spring belt test', testOn: '2026-06-20', locationId: 'waunakee', priceCents: 0, status: 'planned' },
      headJudge: true,
      enabled: true,
      roster: [ada, ben, cy, noa, remy, sloane],
      rankGroups: [
        { key: 'songahm.white', label: 'White' },
        { key: 'songahm.yellow', label: 'Yellow' },
        { key: 'songahm.red_black', label: 'Red / Black' },
        { key: 'songahm.bb1', label: '1st Degree Black Belt' },
      ],
      winners: [
        { award: 'form', rankGroup: '', registrationId: 'r-remy', name: 'Remy Cole' },
        { award: 'weapons', rankGroup: '', registrationId: 'r-cy', name: 'Cy Park' },
        { award: 'sparring', rankGroup: '', registrationId: 'r-sloane', name: 'Sloane Peck' },
        { award: 'attitude', rankGroup: '', registrationId: 'r-remy', name: 'Remy Cole' },
        { award: 'attitude', rankGroup: '', registrationId: 'r-sloane', name: 'Sloane Peck' },
      ],
      tallies: {
        '': {
          form: [{ registrationId: 'r-remy', name: 'Remy Cole', votes: 2 }, { registrationId: 'r-ada', name: 'Ada Nguyen', votes: 1 }],
          weapons: [{ registrationId: 'r-cy', name: 'Cy Park', votes: 2 }],
          sparring: [{ registrationId: 'r-sloane', name: 'Sloane Peck', votes: 2 }, { registrationId: 'r-remy', name: 'Remy Cole', votes: 1 }],
          attitude: [{ registrationId: 'r-remy', name: 'Remy Cole', votes: 1 }, { registrationId: 'r-sloane', name: 'Sloane Peck', votes: 1 }],
        },
        'songahm.white': {
          form: [{ registrationId: 'r-ada', name: 'Ada Nguyen', votes: 1 }],
          weapons: [], sparring: [], attitude: [],
        },
        'songahm.yellow': {
          form: [], weapons: [{ registrationId: 'r-cy', name: 'Cy Park', votes: 2 }], sparring: [], attitude: [],
        },
        'songahm.red_black': {
          form: [{ registrationId: 'r-remy', name: 'Remy Cole', votes: 2 }],
          weapons: [],
          sparring: [{ registrationId: 'r-remy', name: 'Remy Cole', votes: 1 }],
          attitude: [{ registrationId: 'r-remy', name: 'Remy Cole', votes: 1 }],
        },
        'songahm.bb1': {
          form: [], weapons: [],
          sparring: [{ registrationId: 'r-sloane', name: 'Sloane Peck', votes: 2 }],
          attitude: [{ registrationId: 'r-sloane', name: 'Sloane Peck', votes: 1 }],
        },
      },
    };
  }

  function sample(options) {
    var view = options && options.view === 'head' ? 'head' : 'judge';
    return { view: view, filter: '', confirmId: '', queue: 0, drafts: {}, sheet: sampleSheet() };
  }

  function applyTap(model, tap) {
    var next = clone(model);
    var row = tap.id ? rowById(next, tap.id) : null;
    if (tap.type === 'view') {
      next.view = tap.view === 'head' && next.sheet.headJudge ? 'head' : 'judge';
      return next;
    }
    if (tap.type === 'filter') {
      next.filter = tap.rankGroup || '';
      return next;
    }
    if (tap.type === 'confirm') { next.confirmId = tap.id || ''; return next; }
    if (tap.type === 'confirm-clear') { next.confirmId = ''; return next; }
    if (!row) return next;
    if (tap.type === 'promoted') { row.promoted = true; next.confirmId = ''; return next; }
    if (tap.type === 'outcome') {
      row.status = tap.status;
      return next;
    }
    if (tap.type === 'note') {
      row.mine.note = String(tap.note || '').slice(0, 280);
      return next;
    }
    if (tap.type === 'award') {
      var award = AWARDS.filter(function (item) { return item.key === tap.award; })[0];
      if (award) row.mine[award.field] = !row.mine[award.field];
      return next;
    }
    if (tap.type === 'score' && row.sheet === 'rubric') {
      var max = tap.part === 'weapons' ? 2 : 4;
      var value = Number(tap.value);
      if (value >= 0 && value <= max) row.mine[tap.part] = value;
      minePatch(row);
      return next;
    }
    if (tap.type === 'average' && row.average) {
      row.official = {
        form: row.average.form, weapons: row.average.weapons, spar: row.average.spar, total: row.average.total,
        mode: 'average', passed: row.passMark != null && row.average.total >= row.passMark,
      };
      if (next.drafts) delete next.drafts[row.id];
      return next;
    }
    if (tap.type === 'override' && row.sheet === 'rubric') {
      next.drafts = next.drafts || {};
      var draft = next.drafts[row.id] || {
        form: row.official ? row.official.form : null,
        weapons: row.official ? row.official.weapons : null,
        spar: row.official ? row.official.spar : null,
      };
      draft[tap.part] = Number(tap.value);
      next.drafts[row.id] = draft;
      if (draft.form != null && draft.weapons != null && draft.spar != null) {
        var sum = draft.form + draft.weapons + draft.spar;
        row.official = {
          form: draft.form, weapons: draft.weapons, spar: draft.spar, total: sum,
          mode: 'override', passed: row.passMark != null && sum >= row.passMark,
        };
      }
      return next;
    }
    if (tap.type === 'winner') {
      var group = next.filter || '';
      if (group && row.rankGroup !== group) return next;
      var kept = (next.sheet.winners || []).filter(function (item) {
        return !(item.award === tap.award && (item.rankGroup || '') === group && item.registrationId === row.id);
      });
      var already = kept.length !== (next.sheet.winners || []).length;
      if (!already) {
        kept.push({ award: tap.award, rankGroup: group, registrationId: row.id, name: row.name });
      }
      next.sheet.winners = kept;
      return next;
    }
    return next;
  }

  function pad(id, part, max, selected) {
    var html = '';
    for (var n = 0; n <= max; n++) {
      html += '<button type="button" class="' + (selected === n ? 'on' : '') + '" data-act="js-score" data-id="' + esc(id) + '" data-part="' + part + '" data-value="' + n + '">' + n + '</button>';
    }
    return '<div class="js-pad" role="group">' + html + '</div>';
  }

  function awardButtons(row) {
    return '<div class="js-awards">' + AWARDS.map(function (award) {
      var on = row.mine[award.field] ? ' on' : '';
      return '<button type="button" class="' + on + '" aria-pressed="' + (row.mine[award.field] ? 'true' : 'false') + '" data-act="js-award" data-id="' + esc(row.id) + '" data-award="' + award.key + '">' + esc(award.label) + '</button>';
    }).join('') + '</div>';
  }

  function outcomeButtons(row) {
    return '<div class="js-outcomes">' + OUTCOMES.map(function (item) {
      var on = row.status === item.status;
      return '<button type="button" class="' + (on ? 'on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '" data-act="js-outcome" data-id="' + esc(row.id) + '" data-status="' + item.status + '">' + esc(item.label) + '</button>';
    }).join('') + '</div>';
  }

  function statusLabel(status) {
    var found = OUTCOMES.filter(function (item) { return item.status === status; })[0];
    return found ? found.label : 'Registered';
  }

  function passHtml(row, total, complete) {
    if (row.passMark == null) return '';
    if (!complete) return '<span class="badge">Pass mark ' + row.passMark + '/10</span>';
    if (total >= row.passMark) return '<span class="badge ok">Passing ' + total + '/' + row.passMark + '</span>';
    return '<span class="badge bad">Below ' + row.passMark + '/10</span>';
  }

  function studentCard(model, row) {
    var age = row.missingDob || row.age == null ? 'Age not on file' : 'Age ' + row.age;
    var kind = row.blackBelt ? (row.passMark === 7 ? 'Black belt candidate' : 'Black belt') : 'Color belt';
    var next = row.nextRank ? 'Next ' + row.nextRank : 'Next rank not set';
    var html = '<article class="card js-card"><div class="js-who"><span class="js-dot" style="background:' + esc(row.beltColor || '#ddd') + '"></span><div class="js-who-main"><strong>' + esc(row.name) + '</strong><div class="meta">' + esc(row.rankName) + ' · ' + esc(next) + ' · ' + esc(age) + '</div></div></div>';
    html += '<div class="js-pills"><span class="badge">' + esc(kind) + '</span><span class="badge">' + esc(statusLabel(row.status)) + '</span>' + (row.promoted ? '<span class="badge ok">Promoted</span>' : '') + '</div>';
    if (row.sheet === 'rubric') {
      html += '<div class="js-block"><div class="js-label">Form 0–4</div>' + pad(row.id, 'form', 4, row.mine.form) + '</div>';
      html += '<div class="js-block"><div class="js-label">Weapons 0–2</div>' + pad(row.id, 'weapons', 2, row.mine.weapons) + '</div>';
      html += '<div class="js-block"><div class="js-label">Sparring 0–4</div>' + pad(row.id, 'spar', 4, row.mine.spar) + '</div>';
      html += '<div class="js-total-row"><div><div class="js-label">Total</div><div class="js-total">' + row.mine.total + '<span class="meta"> / 10</span></div></div>' + passHtml(row, row.mine.total, row.mine.complete) + '</div>';
    }
    html += '<div class="js-block"><div class="js-label">Recognition</div>' + awardButtons(row) + '</div>';
    html += '<div class="js-block"><div class="js-label">Testing outcome</div>' + outcomeButtons(row) + '</div>';
    html += '<label class="js-block"><div class="js-label">Note</div><input class="js-note" maxlength="280" data-act="js-note" data-id="' + esc(row.id) + '" value="' + esc(row.mine.note || '') + '" placeholder="Optional note"></label>';
    if (model.confirmId === row.id) {
      html += '<div class="js-block"><p>Record this promotion? Marking Passed does not promote.</p><div class="js-pad"><button type="button" class="on" data-act="js-promote-yes" data-id="' + esc(row.id) + '">Confirm promotion</button><button type="button" data-act="js-promote-no" data-id="' + esc(row.id) + '">Cancel</button></div></div>';
    } else if (!row.promoted) {
      html += '<button type="button" class="big" data-act="js-promote" data-id="' + esc(row.id) + '">Record promotion</button>';
    }
    html += '</article>';
    return html;
  }

  function summaryBar(model) {
    var group = model.filter || '';
    var title = group ? 'Final awards · ' + ((model.sheet.rankGroups || []).filter(function (item) { return item.key === group; })[0] || {}).label : 'Final awards · full session';
    var lines = AWARDS.map(function (award) {
      var names = winnersFor(model, award.key).map(function (row) { return row.name; });
      return '<div class="js-award-line"><span>' + esc(award.label) + '</span><strong>' + esc(names.length ? names.join(', ') : '—') + '</strong></div>';
    }).join('');
    return '<section class="js-summary"><h2>' + esc(title || 'Final awards') + '</h2>' + lines + '</section>';
  }

  function filters(model) {
    var current = model.filter || '';
    var chips = '<button type="button" class="chip' + (current ? '' : ' on') + '" data-act="js-filter" data-group="">Full session</button>';
    (model.sheet.rankGroups || []).forEach(function (group) {
      chips += '<button type="button" class="chip' + (current === group.key ? ' on' : '') + '" data-act="js-filter" data-group="' + esc(group.key) + '">' + esc(group.label) + '</button>';
    });
    return '<div class="js-filters">' + chips + '</div>';
  }

  function headCard(model, row) {
    if (row.sheet !== 'rubric') return '';
    var draft = (model.drafts && model.drafts[row.id]) || {};
    var official = row.official;
    var formSel = draft.form != null ? draft.form : (official ? official.form : null);
    var weaponSel = draft.weapons != null ? draft.weapons : (official ? official.weapons : null);
    var sparSel = draft.spar != null ? draft.spar : (official ? official.spar : null);
    var judges = (row.judges || []).map(function (judge) {
      return '<div class="js-judge"><strong>' + esc(judge.label) + '</strong><div class="meta">Form ' + (judge.form == null ? '—' : judge.form) + ' · Weapons ' + (judge.weapons == null ? '—' : judge.weapons) + ' · Sparring ' + (judge.spar == null ? '—' : judge.spar) + ' · Total ' + judge.total + '/10</div>' + (judge.note ? '<div class="meta">' + esc(judge.note) + '</div>' : '') + '</div>';
    }).join('');
    var average = row.average
      ? '<button type="button" class="big primary" data-act="js-average" data-id="' + esc(row.id) + '">Use average ' + row.average.total + '/10</button>'
      : '<p class="meta">Average waits until form, weapons, and sparring each have a score.</p>';
    var officialLine = official
      ? '<p><span class="badge ' + (official.passed ? 'ok' : 'bad') + '">Official ' + official.total + '/10 · ' + (official.mode === 'average' ? 'average' : 'override') + '</span></p>'
      : '<p class="meta">No official score yet.</p>';
    function overridePad(part, max, selected) {
      var html = '';
      for (var n = 0; n <= max; n++) {
        html += '<button type="button" class="' + (selected === n ? 'on' : '') + '" data-act="js-override" data-id="' + esc(row.id) + '" data-part="' + part + '" data-value="' + n + '">' + n + '</button>';
      }
      return '<div class="js-pad">' + html + '</div>';
    }
    return '<article class="card js-card"><div class="js-who"><span class="js-dot" style="background:' + esc(row.beltColor || '#ddd') + '"></span><div class="js-who-main"><strong>' + esc(row.name) + '</strong><div class="meta">' + esc(row.rankName) + ' · pass ' + row.passMark + '/10</div></div></div>' +
      judges + officialLine + average +
      '<div class="js-block"><div class="js-label">Override form</div>' + overridePad('form', 4, formSel) + '</div>' +
      '<div class="js-block"><div class="js-label">Override weapons</div>' + overridePad('weapons', 2, weaponSel) + '</div>' +
      '<div class="js-block"><div class="js-label">Override sparring</div>' + overridePad('spar', 4, sparSel) + '</div></article>';
  }

  function tallyBlock(model) {
    var group = model.filter || '';
    var bag = (model.sheet.tallies && (model.sheet.tallies[group] || model.sheet.tallies[''])) || null;
    if (!bag) return '';
    return AWARDS.map(function (award) {
      var rows = bag[award.key] || [];
      var chosen = {};
      winnersFor(model, award.key).forEach(function (row) { chosen[row.registrationId] = true; });
      var list = rows.length ? rows.map(function (row) {
        return '<button type="button" class="js-vote' + (chosen[row.registrationId] ? ' on' : '') + '" data-act="js-winner" data-id="' + esc(row.registrationId) + '" data-award="' + award.key + '"><span>' + esc(row.name) + '</span><strong>' + row.votes + '</strong></button>';
      }).join('') : '<p class="quiet">No picks yet.</p>';
      return '<div class="js-block"><div class="js-label">' + esc(award.label) + '</div>' + list + '</div>';
    }).join('');
  }

  function render(model) {
    var sheet = model.sheet;
    var view = model.view === 'head' && sheet.headJudge ? 'head' : 'judge';
    var sync = model.queue > 0 ? '<span class="badge js-sync">Saved on this device · ' + model.queue + ' waiting</span>' : '';
    var html = '<div class="js-sheet"><div class="js-top"><button type="button" class="textbtn" data-act="js-back">‹ Testing event</button><h1>' + esc(sheet.event.name) + '</h1><p class="lede">' + esc(sheet.event.testOn) + ' · tap to score. Promotion stays a separate confirm.</p>' + sync + '</div>';
    if (sheet.headJudge) {
      html += '<div class="js-switch"><button type="button" class="chip' + (view === 'judge' ? ' on' : '') + '" data-act="js-view" data-view="judge">My card</button><button type="button" class="chip' + (view === 'head' ? ' on' : '') + '" data-act="js-view" data-view="head">Head judge</button></div>';
    }
    html += filters(model);
    if (view === 'head') {
      html += summaryBar(model);
      html += '<h2>Award votes</h2><p class="meta">Tap a name to set the winner. Tap another name to mark a tie. The bar above is what you read at the end.</p>' + tallyBlock(model);
      var rubricCards = visibleRoster(model).map(function (row) { return headCard(model, row); }).join('');
      html += '<h2>Official scores</h2>' + (rubricCards || '<p class="quiet">No black belts in this group.</p>');
    } else {
      var last = '';
      visibleRoster(model).forEach(function (row) {
        if (row.rankGroup !== last) {
          html += '<h2 class="js-group-h">' + esc(row.rankGroupLabel) + '</h2>';
          last = row.rankGroup;
        }
        html += studentCard(model, row);
      });
    }
    html += '</div>';
    return html;
  }

  var api = {
    QUEUE_KEY: QUEUE_KEY,
    AWARDS: AWARDS,
    readQueue: readQueue,
    writeQueue: writeQueue,
    enqueue: enqueue,
    sample: sample,
    applyTap: applyTap,
    render: render,
  };
  root.CrmJudgeSheet = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
