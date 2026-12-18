/**
 * Touch score sheet for belt testing. Classic script (staff preview) and a
 * plain object on globalThis so tests can load it. No network of its own.
 *
 * Color belts, including Red/Black, are one compact clipboard row: recognition
 * chips, outcome, note, and a separate promotion confirm. 1st Degree and above
 * add the 0–10 rubric on that same row. Nothing here promotes on its own.
 */
(function (root) {
  var QUEUE_KEY = 'lvlupJudgeSheetQueueV1';
  var AWARDS = [
    { key: 'form', field: 'topForm', label: 'Top Traditional Form', short: 'Form' },
    { key: 'weapons', field: 'topWeapons', label: 'Top Weapons', short: 'Weapons' },
    { key: 'sparring', field: 'topSparring', label: 'Top Sparring', short: 'Spar' },
    { key: 'attitude', field: 'topAttitude', label: 'Top Black Belt Attitude', short: 'Attitude' },
  ];
  var OUTCOMES = [
    { status: 'registered', label: 'Registered', short: 'Reg', cls: 'js-reg' },
    { status: 'passed', label: 'Passed', short: 'Pass', cls: 'js-pass' },
    { status: 'not_passed', label: 'Not passed', short: 'Fail', cls: 'js-fail' },
    { status: 'no_show', label: 'No show', short: 'NS', cls: 'js-ns' },
  ];
  var NOTE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 2.4h6.4L13 5.8v7.8H3.2z" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M9.4 2.6v3.2H12.6M5 8.2h6M5 10.6h4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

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
    var tess = color('r-tess', 'Tess Ward', 7, 'White', 'songahm.white', '#f1f5f9', 'Orange', 'registered', {});
    var ben = color('r-ben', 'Ben Ortiz', 9, 'White', 'songahm.white', '#f1f5f9', 'Orange', 'registered', {});
    var cy = color('r-cy', 'Cy Park', 8, 'Yellow', 'songahm.yellow', '#facc15', 'Camo - Recommended', 'passed', { topWeapons: true });
    var hana = color('r-hana', 'Hana Ito', 10, 'Yellow', 'songahm.yellow', '#facc15', 'Camo - Recommended', 'registered', {});
    var noa = color('r-noa', 'Noa Kim', null, 'Yellow', 'songahm.yellow', '#facc15', 'Camo - Recommended', 'registered', {});
    var remy = color('r-remy', 'Remy Cole', 13, 'Red / Black', 'songahm.red_black', '#dc2626', '1st Degree Black Belt', 'registered', { topSparring: true, topAttitude: true, note: 'Strong kick' });
    var quinn = color('r-quinn', 'Quinn Adler', 14, 'Red / Black', 'songahm.red_black', '#dc2626', '1st Degree Black Belt', 'no_show', {});
    var ivo = color('r-ivo', 'Ivo Marin', 15, 'Red / Black', 'songahm.red_black', '#dc2626', '1st Degree Black Belt', 'registered', {});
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
    var ellis = rubric(
      'r-ellis', 'Ellis Ward', 18, '2nd Degree Black Belt', 'songahm.bb2', '#141414', '3rd Degree Black Belt', 8,
      { form: 2, weapons: 1, spar: 3 },
      [
        { label: 'You', form: 2, weapons: 1, spar: 3, total: 6, complete: true, topForm: false, topWeapons: false, topSparring: false, topAttitude: false, note: '' },
        { label: 'Judge 2', form: 2, weapons: 1, spar: 3, total: 6, complete: true, topForm: false, topWeapons: true, topSparring: false, topAttitude: false, note: '' },
      ],
      { form: 2, weapons: 1, spar: 3, total: 6 },
      null,
    );
    return {
      event: { id: 'sample', name: 'Spring belt test', testOn: '2026-06-20', locationId: 'waunakee', priceCents: 0, status: 'planned' },
      headJudge: true,
      enabled: true,
      roster: [ada, tess, ben, cy, hana, noa, remy, quinn, ivo, sloane, ellis],
      rankGroups: [
        { key: 'songahm.white', label: 'White' },
        { key: 'songahm.yellow', label: 'Yellow' },
        { key: 'songahm.red_black', label: 'Red / Black' },
        { key: 'songahm.bb1', label: '1st Degree Black Belt' },
        { key: 'songahm.bb2', label: '2nd Degree Black Belt' },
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
        'songahm.bb2': {
          form: [], weapons: [{ registrationId: 'r-ellis', name: 'Ellis Ward', votes: 1 }], sparring: [], attitude: [],
        },
      },
    };
  }

  function sample(options) {
    var view = options && options.view === 'head' ? 'head' : 'judge';
    return { view: view, filter: '', confirmId: '', expandedId: '', queue: 0, drafts: {}, sheet: sampleSheet() };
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
    if (tap.type === 'expand') {
      next.expandedId = next.expandedId === tap.id ? '' : (tap.id || '');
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

  function pad(id, part, max, selected, act) {
    var html = '';
    for (var n = 0; n <= max; n++) {
      html += '<button type="button" class="' + (selected === n ? 'on' : '') + '" data-act="' + act + '" data-id="' + esc(id) + '" data-part="' + part + '" data-value="' + n + '">' + n + '</button>';
    }
    return '<div class="js-pad" role="group">' + html + '</div>';
  }

  function awardButtons(row) {
    return '<div class="js-awards">' + AWARDS.map(function (award) {
      var on = row.mine[award.field] ? ' on' : '';
      return '<button type="button" class="' + on + '" aria-pressed="' + (row.mine[award.field] ? 'true' : 'false') + '" aria-label="' + esc(award.label) + '" title="' + esc(award.label) + '" data-act="js-award" data-id="' + esc(row.id) + '" data-award="' + award.key + '">' + esc(award.short) + '</button>';
    }).join('') + '</div>';
  }

  function outcomeButtons(row) {
    return '<div class="js-outcomes" role="group" aria-label="Testing outcome">' + OUTCOMES.map(function (item) {
      var on = row.status === item.status;
      return '<button type="button" class="js-out ' + item.cls + (on ? ' on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + esc(item.label) + '" title="' + esc(item.label) + '" data-act="js-outcome" data-id="' + esc(row.id) + '" data-status="' + item.status + '">' + esc(item.short) + '</button>';
    }).join('') + '</div>';
  }

  function passHtml(row, total, complete) {
    if (row.passMark == null) return '';
    var text = total + '/10';
    if (!complete) return '<span class="js-total" title="Pass mark ' + row.passMark + '/10">' + text + '</span>';
    if (total >= row.passMark) return '<span class="js-total ok" title="Passing ' + total + '/' + row.passMark + '">' + text + '</span>';
    return '<span class="js-total bad" title="Below ' + row.passMark + '/10">' + text + '</span>';
  }

  function shortDate(value) {
    var match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return String(value || '');
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return months[Number(match[2]) - 1] + ' ' + Number(match[3]);
  }

  function identity(row) {
    var age = row.missingDob || row.age == null ? 'Age not on file' : 'Age ' + row.age;
    var meta = age;
    if (row.nextRank) meta += ' · → ' + row.nextRank;
    if (row.sheet === 'rubric' && row.passMark != null) meta += ' · pass ' + row.passMark + '/10';
    return '<span class="js-dot" style="background:' + esc(row.beltColor || '#ddd') + '"></span><div class="js-id"><strong>' + esc(row.name) + '</strong><span class="js-meta">' + esc(meta) + '</span></div>';
  }

  function tools(model, row) {
    var noted = !!(row.mine && row.mine.note && String(row.mine.note).trim());
    var open = model.expandedId === row.id;
    var noteBtn = '<button type="button" class="js-ico' + (noted ? ' on' : '') + '" aria-expanded="' + (open ? 'true' : 'false') + '" aria-label="' + (noted ? 'Note saved' : 'Note') + '" data-act="js-expand" data-id="' + esc(row.id) + '">' + NOTE_SVG + '</button>';
    var promote = row.promoted
      ? '<span class="js-promoted">Promoted</span>'
      : '<button type="button" class="js-promote" data-act="js-promote" data-id="' + esc(row.id) + '">Promote</button>';
    return noteBtn + promote;
  }

  function extras(model, row) {
    var html = '';
    if (model.expandedId === row.id) {
      html += '<label class="js-note-row"><span class="js-mini">Note</span><input class="js-note" maxlength="280" data-act="js-note" data-id="' + esc(row.id) + '" value="' + esc(row.mine.note || '') + '" placeholder="Optional note"></label>';
    }
    if (model.confirmId === row.id) {
      html += '<div class="js-confirm"><p>Record this promotion? Marking Passed does not promote.</p><div class="js-confirm-actions"><button type="button" class="js-yes" data-act="js-promote-yes" data-id="' + esc(row.id) + '">Confirm promotion</button><button type="button" data-act="js-promote-no" data-id="' + esc(row.id) + '">Cancel</button></div></div>';
    }
    return html;
  }

  function rubricStrip(id, form, weapons, spar, act) {
    return '<div class="js-rubric">' +
      '<div class="js-part"><b title="Form 0–4">F</b>' + pad(id, 'form', 4, form, act) + '</div>' +
      '<div class="js-part"><b title="Weapons 0–2">W</b>' + pad(id, 'weapons', 2, weapons, act) + '</div>' +
      '<div class="js-part"><b title="Sparring 0–4">S</b>' + pad(id, 'spar', 4, spar, act) + '</div>' +
      '</div>';
  }

  function studentRow(model, row) {
    var kind = row.sheet === 'rubric' ? 'is-rubric' : 'is-color';
    var html = '<article class="js-row ' + kind + '" style="--belt:' + esc(row.beltColor || '#cbd5e1') + '"><div class="js-main">' + identity(row) + outcomeButtons(row) + tools(model, row) + '</div>';
    if (row.sheet === 'rubric') {
      html += '<div class="js-scoreline">' + rubricStrip(row.id, row.mine.form, row.mine.weapons, row.mine.spar, 'js-score') + passHtml(row, row.mine.total, row.mine.complete) + '</div>';
    }
    html += awardButtons(row);
    html += extras(model, row);
    html += '</article>';
    return html;
  }

  function votesFor(model, row) {
    var group = model.filter || '';
    var bag = (model.sheet.tallies && (model.sheet.tallies[group] || (group ? null : model.sheet.tallies['']))) || {};
    var out = {};
    AWARDS.forEach(function (award) {
      var list = bag[award.key] || [];
      var found = list.filter(function (item) { return item.registrationId === row.id; })[0];
      out[award.key] = found ? found.votes : 0;
    });
    return out;
  }

  function winnerButtons(model, row) {
    var votes = votesFor(model, row);
    return '<div class="js-awards">' + AWARDS.map(function (award) {
      var on = winnersFor(model, award.key).some(function (item) { return item.registrationId === row.id; });
      var count = votes[award.key] || 0;
      return '<button type="button" class="js-win' + (on ? ' on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + esc(award.label) + '" title="' + esc(award.label) + '" data-act="js-winner" data-id="' + esc(row.id) + '" data-award="' + award.key + '">' + esc(award.short) + (count ? '<em>' + count + '</em>' : '') + '</button>';
    }).join('') + '</div>';
  }

  function summaryBar(model) {
    var group = model.filter || '';
    var title = group ? 'Final awards · ' + ((model.sheet.rankGroups || []).filter(function (item) { return item.key === group; })[0] || {}).label : 'Final awards · full session';
    var lines = AWARDS.map(function (award) {
      var names = winnersFor(model, award.key).map(function (row) { return row.name; });
      return '<div class="js-award-line"><span title="' + esc(award.label) + '">' + esc(award.short) + '</span><strong>' + esc(names.length ? names.join(', ') : '—') + '</strong></div>';
    }).join('');
    return '<section class="js-summary"><h2>' + esc(title || 'Final awards') + '</h2><div class="js-award-grid">' + lines + '</div></section>';
  }

  function filters(model) {
    var current = model.filter || '';
    var chips = '<button type="button" class="js-chip' + (current ? '' : ' on') + '" data-act="js-filter" data-group="">All</button>';
    (model.sheet.rankGroups || []).forEach(function (group) {
      chips += '<button type="button" class="js-chip' + (current === group.key ? ' on' : '') + '" data-act="js-filter" data-group="' + esc(group.key) + '">' + esc(String(group.label || '').replace(/ Black Belt$/, '')) + '</button>';
    });
    return '<div class="js-filters">' + chips + '</div>';
  }

  function groupHead(row) {
    return '<h2 class="js-group"><i style="background:' + esc(row.beltColor || '#cbd5e1') + '"></i>' + esc(row.rankGroupLabel) + '</h2>';
  }

  function headRow(model, row) {
    if (row.sheet !== 'rubric') {
      return '<article class="js-row is-color is-head" style="--belt:' + esc(row.beltColor || '#cbd5e1') + '"><div class="js-main">' + identity(row) + '</div>' + winnerButtons(model, row) + '</article>';
    }
    var draft = (model.drafts && model.drafts[row.id]) || {};
    var official = row.official;
    var formSel = draft.form != null ? draft.form : (official ? official.form : null);
    var weaponSel = draft.weapons != null ? draft.weapons : (official ? official.weapons : null);
    var sparSel = draft.spar != null ? draft.spar : (official ? official.spar : null);
    var judges = (row.judges || []).map(function (judge) {
      var score = (judge.form == null ? '—' : judge.form) + '·' + (judge.weapons == null ? '—' : judge.weapons) + '·' + (judge.spar == null ? '—' : judge.spar);
      return '<span>' + esc(judge.label) + ' ' + score + (judge.note ? ' · ' + esc(judge.note) : '') + '</span>';
    }).join('');
    var average = row.average
      ? '<button type="button" class="js-avg" data-act="js-average" data-id="' + esc(row.id) + '">Use avg ' + row.average.total + '/10</button>'
      : '<span class="js-meta">Avg waits</span>';
    var officialHtml = official
      ? '<span class="js-total ' + (official.passed ? 'ok' : 'bad') + '" title="Official ' + official.total + '/10 · ' + (official.mode === 'average' ? 'average' : 'override') + '">' + official.total + '/10</span>'
      : '';
    return '<article class="js-row is-rubric is-head" style="--belt:' + esc(row.beltColor || '#cbd5e1') + '"><div class="js-main">' + identity(row) + average + officialHtml + '</div>' +
      (judges ? '<div class="js-judges">' + judges + '</div>' : '') +
      '<div class="js-scoreline">' + rubricStrip(row.id, formSel, weaponSel, sparSel, 'js-override') + '</div>' +
      winnerButtons(model, row) + '</article>';
  }

  function render(model) {
    var sheet = model.sheet;
    var view = model.view === 'head' && sheet.headJudge ? 'head' : 'judge';
    var sync = model.queue > 0 ? '<span class="js-sync">Saved on this device · ' + model.queue + ' waiting</span>' : '';
    var html = '<div class="js-sheet' + (view === 'head' ? ' is-head' : '') + '"><header class="js-top"><button type="button" class="js-back" data-act="js-back" aria-label="Testing event">‹</button><div class="js-heading"><h1>' + esc(sheet.event.name) + '</h1><span class="js-when">' + esc(shortDate(sheet.event.testOn)) + '</span></div>';
    if (sheet.headJudge) {
      html += '<div class="js-switch"><button type="button" class="js-chip' + (view === 'judge' ? ' on' : '') + '" data-act="js-view" data-view="judge">My card</button><button type="button" class="js-chip' + (view === 'head' ? ' on' : '') + '" data-act="js-view" data-view="head">Head judge</button></div>';
    }
    html += sync + '</header>';
    html += filters(model);
    if (view === 'head') html += summaryBar(model);
    var last = '';
    visibleRoster(model).forEach(function (row) {
      if (row.rankGroup !== last) {
        html += groupHead(row);
        last = row.rankGroup;
      }
      html += view === 'head' ? headRow(model, row) : studentRow(model, row);
    });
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
