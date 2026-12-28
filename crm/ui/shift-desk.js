/* My schedule, Time off, Staff schedule and Hours in the CRM: what those four pages share.
 * The pages are in staff-schedule.js, time-off.js and hours.js. The rules are in clock-rules.js, the records in
 * clock-store.js. Everything is behind the switch `staff_schedule`; while it is off nothing here is on the screen.
 *
 * The CRM draws its whole screen again for every small thing. A page and a dialog here are two parts of the screen
 * that are kept and put back, so a time somebody is typing does not go away. */
(function (root) {
  var R = root.CrmClockRules;
  var S = root.CrmClockStore;
  // Who may see hours and payroll. In the classic dashboard school leads may not. To give it to them, add 'lead':
  // they then see the people of their schools only.
  var HOURS = ['admin', 'ops'];
  var TITLES = { 'my-schedule': 'My schedule', 'time-off': 'Time off', 'staff-schedule': 'Staff schedule', hours: 'Hours' };
  var ICONS = { 'my-schedule': 'calendar', 'time-off': 'moon', 'staff-schedule': 'users', hours: 'chart' };
  var CLOCK = 'clock.html';

  var pages = {};
  var acts = {};
  var sets = {};
  var ctx = null;
  var tab = '';
  var page = null;
  var layer = null;
  var asking = null;   // the open dialog: { title, html, wide }
  var typed = false;
  var backTo = '';
  var s = fresh();
  function fresh() { return { view: '', loc: '', team: '', week: '', teamWeek: '', day: '', month: '', from: '', to: '', hours: 'sheet', past: false }; }

  function esc(text) { return ctx.esc(text == null ? '' : text); }
  function icon(name) { return ctx.icon(name); }
  function phone() { return !!(root.matchMedia && root.matchMedia('(max-width: 767px)').matches); }
  function today() { return R.dateKey(S.now()); }
  function d() { return S.data() || {}; }

  /** Who is looking: a classic role, their clock record, and the schools they lead. */
  function who() {
    var rec = S.own();
    var email = ctx.email || '';
    return { role: R.roleOf(rec, ctx.role, ctx.guessed), email: email, name: ctx.name || '', me: ctx.kiosk ? ctx.me : R.mine(d(), email, ctx.name), schools: R.schoolsOf(rec, ctx.allowed), known: !!rec };
  }
  function may(what) { return what === 'hours' ? HOURS.indexOf(who().role) >= 0 : R.may(who(), what); }
  /** The schools on this side of the CRM. */
  function schools() { return R.LOCS.filter(function (row) { return ctx.side === 'goninja' ? R.isNinja(row.id) : ctx.side === 'lvlup' ? !R.isNinja(row.id) : true; }); }
  /** A picked school as a list, or null for everybody. */
  function locs(id) { return id && id !== 'all' ? [id] : schools().length === R.LOCS.length ? null : schools().map(function (row) { return row.id; }); }

  /** Is this person on this side? By the home school, or because they work at a school of this side too.
   * Somebody with no home school, or one this page does not know, is on both, so a request is never lost. */
  function here(one) {
    return !R.LOCS.some(function (row) { return row.id === one.loc; }) || schools().some(function (row) { return row.id === one.loc || R.worksAt(one, row.id); });
  }

  /* ---- The menu ---- */

  function on() { return !!(ctx && ctx.on); }
  function lead() { return ctx.role === 'owner' || ctx.role === 'admin' || ((ctx.role === 'school_lead' || ctx.role === 'ops') && !ctx.guessed); }
  function allowed(id) {
    if (!on()) return false;
    if (id === 'my-schedule' || id === 'time-off') return true;
    if (S.own() && S.data()) return id === 'hours' ? may('hours') : may('edit');
    // Before the records are here, by the CRM role. A manager who is in operations sees Hours once they are.
    return id === 'hours' ? lead() && ctx.role !== 'school_lead' : lead();
  }
  var SHORT = { 'my-schedule': 'My shifts', 'time-off': 'Time off', 'staff-schedule': 'Staff', hours: 'Hours' };
  function tabs() { return ['my-schedule', 'time-off', 'staff-schedule', 'hours'].filter(allowed); }
  /** The rows under MY SHIFT, in one place for every menu. `cls` is railbtn or big. `short` is the narrow menu
   * of an iPad held upright: an icon and one or two words. */
  function menu(cls, at, short) {
    if (!on()) return '';
    var small = cls === 'railbtn';
    function words(name, text) { return small ? '<span class="nav-ico">' + icon(name) + '</span><span>' + text + '</span>' : text; }
    return (short ? '' : '<p class="rail-label">My shift</p>') +
      '<a class="' + cls + '" href="' + CLOCK + '" target="_blank" rel="noopener">' + words('clock', short ? 'Clock' : 'Clock in or out') + '</a>' +
      tabs().map(function (id) {
        return '<button type="button" class="' + cls + (at === id ? (small ? ' on' : ' primary') : '') + '" data-act="tab" data-tab="' + id + '"' + (at === id ? ' aria-current="page"' : '') + '>' + words(ICONS[id], short ? SHORT[id] : TITLES[id]) + '</button>';
      }).join('');
  }
  function finds() {
    var hints = { 'my-schedule': ['Your shifts, and the team', 'work shift cover trade swap'], 'time-off': ['Ask for days off, and your days left', 'pto vacation holiday sick'], 'staff-schedule': ['Who works when, at each school', 'shifts homebase post publish'], hours: ['Time sheets and payroll hours', 'payroll timesheet punches clock'] };
    return tabs().map(function (id) { return { kind: 'page', tab: id, title: TITLES[id], hint: hints[id][0], words: hints[id][1], hash: '#' + id }; });
  }

  /* ---- Drawing ---- */

  function open(id) {
    if (tab !== id) { tab = id; asking = null; typed = false; }
    S.open(!!ctx.kiosk);
  }
  /** The place for the page. The page itself is put there after the CRM has drawn. */
  function html(id) {
    open(id);
    return '<div id="sft-page"></div>';
  }
  function body() {
    if (ctx.kiosk) return pages[tab].html(kit);
    // Without the list, a second record of somebody would be on the schedule, and be posted.
    if (!root.LvlupClockPeople) return '<h1>' + TITLES[tab] + '</h1><div class="note" role="alert">A part of this page did not load. Reload the page.</div>';
    if (S.problem() === 'signed out') return '<h1>' + TITLES[tab] + '</h1><div class="note" role="alert">Your Google sign-in ended. Sign out and sign in again, then open this page.</div>';
    if (S.problem() === 'closed') return '<h1>' + TITLES[tab] + '</h1><div class="note" role="alert">The staff records did not open. Reload the page to try again.</div>';
    if (!S.data() || !S.own()) return '<h1>' + TITLES[tab] + '</h1><p class="quiet" role="status">' + (S.problem() === 'load' || S.offline() ? 'No connection to the staff records. This page tries again by itself.' : 'Loading.') + '</p>';
    if (!allowed(tab)) return '<h1>' + TITLES[tab] + '</h1><div class="note" role="note">Your login cannot open this page. An owner can change that in the classic dashboard, Team Access.</div>';
    return (S.offline() ? '<div class="note sft-off" role="alert">No internet. What you change is shown here and is saved when the internet is back. Keep this page open until then.</div>' : '') + pages[tab].html(kit);
  }
  function spots(node) { return [].map.call(node.querySelectorAll('[data-scroll]'), function (one) { return [one.getAttribute('data-scroll'), one.scrollLeft, one.scrollTop]; }); }
  function scrollTo(node, list) { list.forEach(function (row) { var one = node.querySelector('[data-scroll="' + row[0] + '"]'); if (one) { one.scrollLeft = row[1]; one.scrollTop = row[2]; } }); }
  function cursor() {
    var at = root.document.activeElement;
    if (!at || !at.id || !((page && page.contains(at)) || (layer && layer.contains(at)))) return null;
    var out = { id: at.id };
    try { out.from = at.selectionStart; out.to = at.selectionEnd; } catch (err) { /* a date has none */ }
    return out;
  }
  function refocus(at) {
    var one = at && root.document.getElementById(at.id);
    if (!one || one === root.document.activeElement) return;
    one.focus({ preventScroll: true });
    try { if (at.from != null) one.setSelectionRange(at.from, at.to); } catch (err) { /* a date has none */ }
  }
  function draw() {
    if (!ctx || !page || !page.isConnected) return;
    var at = cursor();
    var where = spots(page);
    page.innerHTML = body();
    scrollTo(page, where);
    refocus(at);
  }
  function drawDialog(first) {
    if (!layer) return;
    layer.className = asking ? 'sft-layer' + (asking.wide ? ' wide' : '') : '';
    layer.innerHTML = asking ? '<button type="button" class="sft-back" data-act="sft-away" tabindex="-1" aria-label="Close"></button>' +
      '<div class="sft-panel" role="dialog" aria-modal="true" aria-labelledby="sft-title" data-scroll="panel"><div class="sft-top"><h2 id="sft-title" tabindex="-1">' + esc(asking.title) + '</h2><button type="button" class="sft-x" data-act="sft-close" aria-label="Close">' + icon('x') + '</button></div>' + asking.html + '</div>' : '';
    if (asking && first) { var box = layer.querySelector('[data-first]') || layer.querySelector('#sft-title'); if (box) box.focus({ preventScroll: true }); }
  }
  /** Opens a dialog, or draws the open one again when `keepIt` is set. */
  function ask(next, keepIt) {
    if (!keepIt) { backTo = root.document.activeElement && root.document.activeElement.id || ''; typed = false; }
    var at = keepIt ? cursor() : null;
    var where = layer && keepIt ? spots(layer) : [];
    asking = next;
    if (layer && !layer.isConnected) root.document.getElementById('app').appendChild(layer);
    drawDialog(!keepIt);
    if (keepIt) { scrollTo(layer, where); refocus(at); }
  }
  function close() {
    asking = null;
    typed = false;
    drawDialog();
    if (backTo) refocus({ id: backTo });
  }
  /** What is in the open dialog, by the names of its boxes. */
  function form() {
    var out = {};
    [].forEach.call(layer.querySelectorAll('[name]'), function (one) {
      if (one.type === 'checkbox') { out[one.name] = out[one.name] || []; if (one.checked) out[one.name].push(one.value); } else if (one.type === 'radio') { if (one.checked) out[one.name] = one.value; } else out[one.name] = one.value;
    });
    return out;
  }
  function wrong(text) {
    var box = layer.querySelector('.sft-wrong');
    if (box) { box.textContent = text; box.hidden = !text; }
  }

  /** Save, close the dialog, and say so when the database has it. */
  function save(changes, words) {
    if (!Object.keys(changes).length) { close(); return Promise.resolve(false); }
    close();
    var sent = S.save(changes);
    draw();
    return sent.then(function () { if (words) ctx.toast('ok', words); return true; }, function () { ctx.toast('bad', 'That was not saved. Reload the page and try once more.'); draw(); return false; });
  }

  /* ---- Small parts ---- */

  function button(act, words, more, cls) { return '<button type="button" class="big' + (cls ? ' ' + cls : '') + '" data-act="sft-' + act + '"' + data(more) + '>' + words + '</button>'; }
  function data(more) { return Object.keys(more || {}).map(function (key) { return key === 'id' ? ' id="' + esc(more[key]) + '"' : ' data-' + key + '="' + esc(more[key]) + '"'; }).join(''); }
  function field(words, box, hint) { return '<label class="sft-field"><span>' + words + '</span>' + box + (hint ? '<small>' + hint + '</small>' : '') + '</label>'; }
  function input(name, type, value, more) { return '<input id="sft-' + name + '" name="' + name + '" type="' + type + '" value="' + esc(value) + '"' + (more || '') + '>'; }
  function select(name, rows, value, more) { return '<select id="sft-' + name + '" name="' + name + '"' + (more || '') + '>' + rows.map(function (row) { return '<option value="' + esc(row[0]) + '"' + (row[0] === value ? ' selected' : '') + '>' + esc(row[1]) + '</option>'; }).join('') + '</select>'; }
  /** Two or three choices next to each other. `set` is the name of what changes. */
  function choice(set, rows, value, label) {
    return '<div class="sft-choice" role="group" aria-label="' + esc(label) + '">' + rows.map(function (row) { return '<button type="button" id="sft-' + set + '-' + esc(row[0]) + '" data-act="sft-set" data-set="' + set + '" data-value="' + esc(row[0]) + '" aria-pressed="' + (row[0] === value) + '">' + esc(row[1]) + '</button>'; }).join('') + '</div>';
  }
  function chips(set, value) {
    var list = schools();
    if (list.length < 2) return '';
    return '<div class="sft-chips" role="group" aria-label="School" data-scroll="' + set + '">' + [{ id: 'all', short: 'All' }].concat(list).map(function (row) {
      return '<button type="button" class="chip' + (row.id === value ? ' on' : '') + '" id="sft-' + set + '-' + row.id + '" data-act="sft-set" data-set="' + set + '" data-value="' + row.id + '" aria-pressed="' + (row.id === value) + '">' + esc(ctx.side === 'goninja' ? row.short.replace('GN ', '') : row.short) + '</button>';
    }).join('') + '</div>';
  }
  function weekBar(set, from) {
    var now = R.monday(today());
    return '<div class="sft-week"><button type="button" class="sft-arrow" id="sft-' + set + '-back" data-act="sft-set" data-set="' + set + '" data-value="' + R.addDays(from, -7) + '" aria-label="The week before">' + arrow('left') + '</button>' +
      '<strong>' + esc(span(from, R.addDays(from, 6))) + '</strong>' +
      '<button type="button" class="sft-arrow" id="sft-' + set + '-next" data-act="sft-set" data-set="' + set + '" data-value="' + R.addDays(from, 7) + '" aria-label="The week after">' + arrow('right') + '</button>' +
      (from === now ? '<span class="sft-now">This week</span>' : '<button type="button" class="chip" id="sft-' + set + '-now" data-act="sft-set" data-set="' + set + '" data-value="' + now + '">This week</button>') + '</div>';
  }
  function arrow(way) { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + (way === 'left' ? 'm14 6-6 6 6 6' : 'm10 6 6 6-6 6') + '"/></svg>'; }
  /** 'Dec 28 to Jan 3' */
  function span(from, to) {
    function short(day) { return R.MON[Number(day.slice(5, 7)) - 1] + ' ' + Number(day.slice(8, 10)); }
    var year = from.slice(0, 4) !== to.slice(0, 4) || from.slice(0, 4) !== today().slice(0, 4) ? ', ' + to.slice(0, 4) : '';
    return (from === to ? short(from) : short(from) + ' to ' + (from.slice(0, 7) === to.slice(0, 7) ? Number(to.slice(8, 10)) : short(to))) + year;
  }
  function when(ms) { var day = R.dateKey(ms); return (day === today() ? 'today' : R.dayWords(day, today())) + ', ' + R.timeOf(ms); }
  function people(list, value, first) { return (first ? [['', first]] : []).concat(list.map(function (one) { return [one.id, R.label(one)]; })); }
  function acts_(list) { return '<div class="sft-acts">' + list.filter(Boolean).join('') + '</div>'; }

  /* ---- Clicks and typing ---- */

  function handle(act, el) {
    if (!on() || act.indexOf('sft-') !== 0) return false;
    var name = act.slice(4);
    if (name === 'close' || (name === 'away' && !typed)) close();
    else if (name === 'set') { set(el.getAttribute('data-set'), el.getAttribute('data-value')); }
    else if (acts[name]) acts[name](el, kit);
    return true;
  }
  function set(key, value) { if (sets[key]) sets[key](value, kit); else { s[key] = value; draw(); } }
  function mine(node) { return !!node && !!((page && page.contains(node)) || (layer && layer.contains(node))); }
  function onInput(node) { if (!mine(node)) return false; if (layer.contains(node)) typed = true; return true; }
  function onChange(node) {
    if (!mine(node)) return false;
    if (layer.contains(node)) typed = true;
    var key = node.getAttribute('data-set');
    if (key) set(key, node.type === 'checkbox' ? node.checked : node.value);
    return true;
  }

  /* ---- Around a redraw of the CRM ---- */

  function keep() {
    if (!page || !page.isConnected) return null;
    return { at: cursor(), page: spots(page), layer: spots(layer) };
  }
  function restore(kept) {
    var place = on() && root.document.getElementById('sft-page');
    if (!place) { asking = null; typed = false; return; }
    if (!page) {
      page = root.document.createElement('section');
      page.className = 'sft';
      layer = root.document.createElement('div');
      layer.addEventListener('keydown', keys);
      if (root.CrmShiftDrag) root.CrmShiftDrag(page, kit);
    }
    page.setAttribute('data-page', tab);
    place.replaceWith(page);
    root.document.getElementById('app').appendChild(layer);
    page.innerHTML = body();
    if (kept) scrollTo(page, kept.page);
    drawDialogSame(kept);
    if (kept) refocus(kept.at);
  }
  /** The dialog node still has its boxes with what was typed. It is only built again when it is another one. */
  function drawDialogSame(kept) { if (!asking || !layer.firstChild) drawDialog(!!asking); else if (kept) scrollTo(layer, kept.layer); }
  function keys(event) {
    if (event.key === 'Escape') { event.stopPropagation(); if (!typed) close(); else wrong('Press Cancel to close without saving.'); }
    if (event.key !== 'Tab' || !asking) return;
    var all = [].filter.call(layer.querySelectorAll('button, input, select, textarea, a[href]'), function (one) { return !one.disabled && one.tabIndex >= 0 && one.offsetParent; });
    var last = all[all.length - 1];
    if (event.shiftKey ? root.document.activeElement === all[0] : root.document.activeElement === last) { event.preventDefault(); (event.shiftKey ? last : all[0]).focus(); }
  }

  var kit = {
    R: R, S: S, s: s, d: d, who: who, may: may, today: today, phone: phone, schools: schools, locs: locs, here: here, ctx: function () { return ctx; },
    esc: esc, icon: icon, button: button, field: field, input: input, select: select, choice: choice, chips: chips, weekBar: weekBar, span: span, when: when, people: people, acts: acts_, arrow: arrow,
    ask: ask, close: close, form: form, wrong: wrong, save: save, draw: draw, toast: function (tone, words) { ctx.toast(tone, words); },
  };

  S.listen(function () { draw(); });

  root.CrmShiftDesk = {
    TITLES: TITLES, CLOCK: CLOCK,
    /** What the CRM knows: { on, esc, icon, toast, role, guessed, email, name, allowed, side, scope }. Before each draw. */
    use: function (next) { ctx = next; },
    add: function (id, one) { if (id) pages[id] = one; Object.assign(acts, one.acts); Object.assign(sets, one.sets); },
    on: on, owns: function (id) { return Object.prototype.hasOwnProperty.call(TITLES, id); }, allowed: allowed, menu: menu, finds: finds,
    html: html, draw: draw, close: close, handle: handle, onInput: onInput, onChange: onChange, keep: keep, restore: restore,
    unsaved: function () { return typed || S.saving() > 0; },
    reset: function () { S.reset(); s = Object.assign(s, fresh()); tab = ''; asking = null; typed = false; if (page) page.innerHTML = ''; if (layer) layer.innerHTML = ''; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
