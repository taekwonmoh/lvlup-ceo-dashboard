/* ============================================
   Go Ninja: book camp weeks, no-school days, and Parent Night Out, and pay for all of it at once

   Step 1: the location, the children, and one list of dates with a box for each child.
   Step 2: the parent, allergies and pickup people, the waiver, one total, and the card.

   Prices, spots, and the total always come from the server. The card goes from this page straight to
   Authorize.net (Accept.js), which gives back a token that works once. Only the token is sent to our
   system. This page says "booked" only when the server does.

   One press of Pay has one key, saved in this tab before anything is sent. If the answer is lost, the
   page asks what happened to that key, and pressing Pay again uses the same key, so nobody pays twice.
   What was typed, never the card, is kept in this tab until the booking is paid.
   ============================================ */
(function () {
  'use strict';

  const P = window.GoNinjaParty;
  const C = window.GoNinjaCamp;
  const { esc } = P;
  const { call, money, KINDS, wrong, right, idOf } = C;
  const SAVED = 'gnCampPay';
  const DRAFT = 'gnCampDraft';
  const MOST_CHILDREN = 6;
  const el = id => document.getElementById(id);
  const view = el('gpView');
  const REACH = 'We could not reach Go Ninja to see if your payment went through. Do not pay again yet.';
  const LOST = 'The connection dropped before we got an answer. Nothing was charged. Press Pay again.';

  const st = {
    locationId: '', kind: 'summer_week', at: {}, config: {}, step: 1, view: '', key: '', busy: false, polls: 0, wantDate: '',
    quote: null, quoteFor: '', asking: '', quoteWords: '', timer: 0, saveTimer: 0, pushed: false,
  };
  let form = null;

  // --- What this tab and this address remember ---

  const store = (name, value) => { try { if (value === null) sessionStorage.removeItem(name); else sessionStorage.setItem(name, JSON.stringify(value)); } catch (err) { /* private mode */ } };
  const stored = name => { try { return JSON.parse(sessionStorage.getItem(name)) || {}; } catch (err) { return {}; } };
  const remember = () => store(SAVED, { key: st.key, locationId: st.locationId });
  function forget() { st.key = ''; store(SAVED, null); }
  function newKey() { return Array.from(crypto.getRandomValues(new Uint8Array(18)), b => ('0' + b.toString(16)).slice(-2)).join(''); }
  function saveDraft() {
    clearTimeout(st.saveTimer);
    st.saveTimer = setTimeout(() => { if (form) store(DRAFT, { form: Object.assign({}, form, { signed: false }), locationId: st.locationId, kind: st.kind }); }, 250);
  }
  function dropDraft() { clearTimeout(st.saveTimer); form = null; store(DRAFT, null); }

  const newKid = last => ({ ref: 'c' + newKey().slice(0, 8), first: '', last: last || '', birth: '', afterSchool: false, same: true, picks: { goninjaW: [], goninjaV: [] }, care: Object.assign(C.emptyCare(), { medicalNotes: '' }) });
  function readDraft() {
    const saved = stored(DRAFT).form;
    if (saved && Array.isArray(saved.kids) && saved.kids.length && saved.buyer) {
      saved.kids.forEach(kid => { kid.care = Object.assign(C.emptyCare(), kid.care || {}, { medicalNotes: (kid.care && kid.care.medicalNotes) || '' }); });
      saved.confirmed = saved.confirmed === true;
      return saved;
    }
    return { signer: '', signed: false, confirmed: false, buyer: { name: '', email: '', phone: '' }, kids: [newKid()] };
  }
  const familyToken = () => {
    try { return sessionStorage.getItem('lvlupCrmApiToken') || localStorage.getItem('gnFamilyToken') || window.GN_FAMILY_TOKEN || ''; } catch (err) { return ''; }
  };
  function askPrefill() {
    const token = familyToken();
    if (!token) return Promise.resolve(null);
    const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    const api = (local ? 'http://127.0.0.1:8791' : 'https://lvlup-crm-api-prod.mike-moh.workers.dev') + '/v1/public/camp-booking/prefill';
    return fetch(api, { headers: { authorization: 'Bearer ' + token }, credentials: 'omit', cache: 'no-store' })
      .then(res => res.json().then(body => (res.status === 200 && body && body.signedIn ? body : null)))
      .catch(() => null);
  }
  function applyPrefill(data) {
    if (!data || !form) return;
    if (data.parent) {
      if (!form.buyer.name && data.parent.name) form.buyer.name = data.parent.name;
      if (!form.buyer.email && data.parent.email) form.buyer.email = data.parent.email;
      if (!form.buyer.phone && data.parent.phone) form.buyer.phone = data.parent.phone;
    }
    (data.children || []).forEach((child, n) => {
      if (!form.kids[n]) form.kids.push(newKid(child.last || ''));
      const kid = form.kids[n];
      if (!kid.first && child.first) kid.first = child.first;
      if (!kid.last && child.last) kid.last = child.last;
      if (!kid.birth && child.birthDate) {
        const iso = String(child.birthDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
        kid.birth = iso ? Number(iso[2]) + '/' + Number(iso[3]) + '/' + iso[1] : child.birthDate;
      }
      if (!kid.care.medicalNotes && child.medicalNotes) kid.care.medicalNotes = child.medicalNotes;
    });
    form.prefilled = true;
    form.confirmed = false;
  }

  const bookAddress = () => location.pathname + '?location=' + st.locationId + '&program=' + st.kind;
  function addressIsOrder() { history.replaceState(null, '', location.pathname + '#order=' + st.key); }

  // --- Views ---

  function page(name, html, title) {
    st.view = name;
    lock(false);
    el('gcForm').hidden = true;
    view.hidden = false;
    view.innerHTML = html;
    document.title = (title || 'Book camp') + ' | Go Ninja';
    window.scrollTo(0, 0);
  }
  const loading = words => page('loading', '<div class="gp-card"><p role="status">' + words + '</p></div>');
  function off(message) {
    page('off', (message ? '<p class="gp-note" role="alert">' + esc(message) + '</p>' : '') + C.notice(st.kind));
  }
  function showForm() {
    st.view = 'form';
    view.hidden = true;
    view.innerHTML = '';
    el('gcForm').hidden = false;
    document.title = 'Book camp | Go Ninja';
  }
  /** While a payment is on its way nothing on the form can be changed. */
  function lock(on) { st.busy = on; el('gcFields').inert = on; }

  /** The server's words, always with whether money was taken. */
  function said(res, fallback) {
    const words = (res && res.body.error && res.body.error.message) || fallback;
    return /charged|do not pay again/i.test(words) ? words : words + ' Nothing was charged.';
  }
  function top(words) {
    el('gcTop').innerHTML = words ? '<p class="gp-note">' + esc(words) + '</p>' : '';
  }

  // --- What is open ---

  const here = () => st.at[st.locationId] || null;
  const schoolName = id => P.SCHOOLS.find(s => s.id === id).name;
  const programOf = (data, kind) => (data && data.programs.find(p => p.kind === kind)) || null;
  const sessionOf = id => (here() ? here().sessions.find(s => s.sessionId === id) : null);
  const picksOf = kid => kid.picks[st.locationId];

  /** One location, or null when nothing is open there or it cannot take cards. */
  function loadLocation(id) {
    return Promise.all([call('/open?locationId=' + id, null, 8000), call('/pay-config?locationId=' + id, null, 8000)]).then(([open, config]) => {
      const b = open && open.status === 200 ? open.body : null;
      const good = b && b.on === true && Array.isArray(b.sessions) && Array.isArray(b.programs) && config && config.body.ready === true && config.body.clientKey;
      if (good) {
        b.programs = b.programs.filter(p => KINDS[p.kind] && p.on === true);
        b.sessions = b.sessions.filter(s => s && s.sessionId && KINDS[s.kind] && s.priceCents > 0 && programOf(b, s.kind));
      }
      st.at[id] = good && b.programs.length ? b : null;
      st.config[id] = good ? config.body : null;
    });
  }

  /** Dates that are gone or full leave the list, and the family hears which. */
  function dropGone() {
    if (!here()) return '';
    const lost = [];
    form.kids.forEach((kid, n) => {
      const keep = [];
      picksOf(kid).forEach(id => {
        const s = sessionOf(id);
        const before = form.kids.slice(0, n).filter(k => picksOf(k).includes(id)).length;
        if (s && s.left > before && !tooYoung(kid, s)) keep.push(id); else lost.push((s ? dateWords(s) : st.kind === 'movement_academy' ? 'A class that closed' : 'A date that closed') + ' for ' + kidName(kid, n));
      });
      kid.picks[st.locationId] = keep;
    });
    return lost.length ? 'We took this off your list: ' + lost.join('. ') + '.' : '';
  }

  // --- Words ---

  const kidName = (kid, n) => kid.first.trim() || 'Child ' + (n + 1);
  const dateWords = s => (C.shortName(s) ? C.shortName(s) + ', ' : '') + s.when;
  const places = () => (here() ? form.kids.reduce((sum, kid) => sum + picksOf(kid).length, 0) : 0);
  const chosenKinds = () => Array.from(new Set(form.kids.flatMap(kid => picksOf(kid).map(id => (sessionOf(id) || {}).kind))));
  /** What is chosen, or the program on the screen while nothing is, is weekly classes only. */
  const forClasses = () => C.classesOnly(chosenKinds().length ? chosenKinds() : [st.kind]);
  function placesWords() {
    const kinds = chosenKinds();
    const word = kinds.length === 1 && KINDS[kinds[0]] ? KINDS[kinds[0]] : { one: 'date', many: 'dates' };
    return C.count(places(), word.one, word.many) + (form.kids.length > 1 ? ' for ' + C.count(form.kids.filter(kid => picksOf(kid).length).length, 'child', 'children') : '');
  }
  const DAY = date => P.sayDate(date, { month: undefined, day: undefined, year: undefined });
  /** "Monday to Friday" for a camp week. A weekly class says its weekday in its own words. */
  const daysWords = s => (s.days && s.days.length > 1 && !s.weekly ? DAY(s.from) + ' to ' + DAY(s.to) : '');
  /** The value every date has, or '' when they differ. */
  const allSame = (rows, of) => (rows.length && rows.every(row => of(row) === of(rows[0])) ? of(rows[0]) : '');

  // --- Birth dates and ages ---

  /** '2019-05-02' from 5/2/2019, 05022019, or 2019-05-02. '' when it is not a day. */
  function birthOf(text) {
    const t = String(text || '').trim();
    const us = t.match(/^(\d{1,2})[\/. -](\d{1,2})[\/. -](\d{4})$/) || t.match(/^(\d{2})(\d{2})(\d{4})$/);
    const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const parts = us ? [us[3], us[1], us[2]] : iso ? iso.slice(1) : null;
    if (!parts) return '';
    const day = parts[0] + '-' + ('0' + parts[1]).slice(-2) + '-' + ('0' + parts[2]).slice(-2);
    const date = new Date(day + 'T12:00:00Z');
    return !isNaN(date) && date.toISOString().slice(0, 10) === day ? day : '';
  }
  const ageOn = (birth, day) => Number(day.slice(0, 4)) - Number(birth.slice(0, 4)) - (day.slice(5) < birth.slice(5) ? 1 : 0);
  const goodBirth = kid => {
    const birth = birthOf(kid.birth), today = here() ? here().today : '';
    return birth && today && birth <= today && ageOn(birth, today) <= 17 ? birth : '';
  };
  /** The ages of one date on its first day. A class has its own. An older answer has only the youngest age of the program. */
  function displayMinOf(program, kind) {
    if (program && program.displayMinAge != null) return program.displayMinAge;
    if (kind === 'summer_week') return 7;
    return (program && program.minAge) || null;
  }
  function agesOf(session) {
    const program = programOf(here(), session.kind) || {};
    const min = session.minAge != null ? session.minAge : program.minAge || null;
    const shownMin = session.weekly || session.kind === 'movement_academy' ? min : (displayMinOf(program, session.kind) ?? min);
    return { min, shownMin, max: session.maxAge != null ? session.maxAge : null };
  }
  /** 'young', 'old', or '' when the child fits or the birth date is not typed yet. */
  function outside(kid, session) {
    const birth = goodBirth(kid), ages = agesOf(session);
    if (!birth) return '';
    const age = ageOn(birth, session.from);
    return ages.min != null && age < ages.min ? 'young' : ages.max != null && age > ages.max ? 'old' : '';
  }
  const tooYoung = (kid, session) => !!outside(kid, session);
  /** Slashes come by themselves on a number keyboard. */
  function slashes(input, evt) {
    if (evt.inputType && evt.inputType.indexOf('delete') === 0) return;
    if (/^\d{2}$/.test(input.value) || /^\d{1,2}\/\d{2}$/.test(input.value)) input.value += '/';
  }

  // --- Step 1 ---

  function renderWhere() {
    const data = here();
    const kinds = Object.keys(KINDS).filter(kind => kind === st.kind || programOf(data, kind));
    el('gcWhere').innerHTML = '<div class="gp-tabs" role="group" aria-label="Location">' + P.SCHOOLS.map(s =>
      '<button type="button" data-school="' + s.id + '" aria-pressed="' + (s.id === st.locationId) + '">' + s.name + '</button>').join('') + '</div>' +
      (kinds.length > 1 ? '<div class="gc-programs" role="group" aria-label="Program">' + kinds.map(kind => {
        const n = form.kids.reduce((sum, kid) => sum + picksOf(kid).filter(id => (sessionOf(id) || {}).kind === kind).length, 0);
        return '<button type="button" data-kind="' + kind + '" aria-pressed="' + (kind === st.kind) + '">' + KINDS[kind].name + (n ? '<span class="gc-count">' + n + '<span class="gc-sr"> chosen</span></span>' : '') + '</button>';
      }).join('') + '</div>' : '');
  }

  function renderKids() {
    const asks = here() && here().sessions.some(s => s.kind === st.kind && s.afterSchoolCents != null);
    el('gcKids').innerHTML = '<h2 id="gcKidsTitle">Who is coming?</h2>' + form.kids.map((kid, n) => {
      const path = 'kids.' + n;
      return '<div class="gc-kid" role="group" aria-label="' + (form.kids.length > 1 ? 'Child ' + (n + 1) : 'Your child') + '">' +
        (form.kids.length > 1 ? '<div class="gc-kid__head"><h3>Child ' + (n + 1) + '</h3><button type="button" class="gp-link" data-drop="' + n + '" aria-label="Remove child ' + (n + 1) + '">Remove</button></div>' : '') +
        '<div class="gp-row gc-row--kid">' + C.field('First name', path + '.first', kid.first, 'autocomplete="off" maxlength="40"') + C.field('Last name', path + '.last', kid.last, 'autocomplete="off" maxlength="40"') +
        C.field('Date of birth', path + '.birth', kid.birth, 'inputmode="numeric" autocomplete="bday" maxlength="10" placeholder="MM/DD/YYYY"') + '</div>' +
        '<p class="gc-help">Date of birth is required. Summer Camp is for ages 7 and up.</p>' +
        (asks || kid.afterSchool ? C.check('This child is in our After School program', path + '.afterSchool', kid.afterSchool) : '') + '</div>';
    }).join('') + (form.kids.length < MOST_CHILDREN ? '<button type="button" class="gc-add" data-kid-more>Add another child</button>' : '');
  }

  function renderDates() {
    const data = here(), program = programOf(data, st.kind), box = el('gcDates');
    const words = KINDS[st.kind];
    // The page was made for camp. A class is not a camp, so the title follows the program.
    const head = st.kind === 'movement_academy' ? 'Book a class' : 'Book camp';
    if (el('gcTitle').textContent !== head) el('gcTitle').textContent = head;
    if (st.view === 'form') document.title = head + ' | Go Ninja';
    el('gcKids').hidden = !program;
    if (st.step === 1) renderSteps();
    if (!program) {
      box.innerHTML = '<h2 id="gcDatesTitle">' + words.name + ' at ' + schoolName(st.locationId) + '</h2>' + C.notice(st.kind);
      return;
    }
    const rows = data.sessions.filter(s => s.kind === st.kind), weekly = st.kind === 'movement_academy';
    const days = allSame(rows, daysWords), time = weekly ? '' : allSame(rows, s => C.span(s.start, s.end)); // a class row always has its own time
    const year = allSame(rows, s => (s.from.slice(0, 4) === s.to.slice(0, 4) ? s.to.slice(0, 4) : ''));
    const early = program.early || [];
    const school = allSame(rows, s => (s.afterSchoolCents == null ? '' : String(s.afterSchoolCents)));
    box.innerHTML = '<h2 id="gcDatesTitle">Choose your ' + words.many + (year ? ' in ' + year : '') + '</h2>' +
      '<p class="gp-meta">' + words.name + ' at Go Ninja ' + schoolName(st.locationId) + (weekly ? '. Each class has its own ages' : displayMinOf(program, st.kind) ? '. Ages ' + displayMinOf(program, st.kind) + ' and up' : '') + '.' + (days || time ? '<br>' + [days, time].filter(Boolean).join(', ') + '.' : '') + '</p>' +
      (early.length ? '<p class="gc-early"><strong>' + esc(early[0].words) + '</strong><span>' + early.slice(1).map(step => 'Then ' + esc(step.words) + '.').join(' ') + (early.length > 1 ? ' After that, full price.' : 'After that, full price.') + '</span></p>' : '') +
      '<p class="gp-meta">Prices are for one child' + (words.one === 'week' ? ', for the whole week' : weekly ? ', for every class of the session' : '') + '. The card fee is added to the total.' + (school ? ' ' + money(Number(school), true) + ' for a child in our After School program.' : '') + '</p><p class="gp-meta">Booked before? Choose only new ' + (weekly ? 'classes. The classes' : 'dates. The dates') + ' you have are on your private page.</p>' +
      (rows.length ? '<ul class="gc-list">' + rows.map(s => row(s, days, time, year)).join('') + '</ul>' : '<p class="gp-empty">' + (weekly ? 'No classes are open right now.' : 'No dates are open right now.') + ' Email <a href="mailto:contact@letsgoninja.com">contact@letsgoninja.com</a>.</p>');
    markRows();
  }

  /** "Ages 5-6". A class with another name says its ages first: "Ages 8 to 12, Big kids". */
  function classTitle(s) {
    const name = C.shortName(s), ages = C.agesWords(s.minAge, s.maxAge);
    if (!ages) return name || 'Movement Academy';
    const plain = words => words.toLowerCase().replace(/\s*[-\u2013]\s*|\s+to\s+/g, '-');
    if (plain(name).startsWith(plain(ages)) && !/\d/.test(plain(name).charAt(plain(ages).length))) return name;
    // A name that is only other ages is out of date. The ages of the class are the ones that count.
    return !name || /^ages?\s*\d+(\s*(-|\u2013|to)\s*\d+|\s*and up|\s*\+)?$/i.test(name) ? ages : ages + ', ' + name;
  }

  function row(s, days, time, year) {
    const when = year ? s.when.replace(', ' + year, '') : s.when;
    const weekly = s.weekly && when.match(/^(\w+days), (.+)$/); // "Mondays, Jan 11 to Mar 1 (8 classes)"
    const about = (s.weekly ? [weekly ? weekly[1] : '', C.span(s.start, s.end), weekly ? weekly[2] : when]
      : [C.shortName(s), days ? '' : daysWords(s), time ? '' : C.span(s.start, s.end)]).filter(Boolean).map(esc);
    const left = s.full ? '<strong>Full</strong>' : '<span' + (s.left <= 5 ? ' class="gc-few"' : '') + '>' + esc(String(s.words || C.count(s.left, 'spot left', 'spots left')).replace(/\.$/, '')).replace(/ /g, '&nbsp;') + '</span>';
    return '<li class="gc-item' + (s.full ? ' gc-item--full' : '') + (form.kids.length < 4 ? ' gc-item--line' : '') + '" data-row="' + esc(s.sessionId) + '" role="group" aria-labelledby="w-' + esc(s.sessionId) + ' p-' + esc(s.sessionId) + '">' +
      '<div id="w-' + esc(s.sessionId) + '"><p class="gc-date">' + esc(s.weekly ? classTitle(s) : when) + '</p><p class="gp-meta">' + about.concat(left).join('<span aria-hidden="true"> &middot; </span><span class="gc-sr">, </span>') + '</p></div>' +
      '<div class="gc-price" id="p-' + esc(s.sessionId) + '"><strong>' + money(s.priceCents, true) + '</strong>' + (s.listCents > s.priceCents ? '<span class="gc-sr"> instead of </span><s>' + money(s.listCents, true) + '</s>' : '') + '</div>' +
      (s.full ? '' : '<div class="gc-chips">' + form.kids.map((kid, n) => '<label class="gc-chip"><input type="checkbox" data-pick="' + n + '" value="' + esc(s.sessionId) + '"><span data-name="' + n + '"></span></label>').join('') + '</div>') + '</li>';
  }

  /** The boxes as they are now: chosen, too young, or no spot left for one more. */
  function markRows() {
    document.querySelectorAll('[data-row]').forEach(item => {
      const s = sessionOf(item.dataset.row), taken = form.kids.filter(kid => picksOf(kid).includes(s.sessionId)).length;
      item.classList.toggle('gc-item--on', taken > 0);
      item.querySelectorAll('[data-pick]').forEach(input => {
        const n = Number(input.dataset.pick), kid = form.kids[n], on = picksOf(kid).includes(s.sessionId), young = outside(kid, s);
        input.checked = on;
        input.disabled = !on && (young || taken >= s.left);
        const name = item.querySelector('[data-name="' + n + '"]');
        const words = young ? kidName(kid, n) + (young === 'old' ? ' is too old' : ' is too young') : input.disabled ? 'No spot left for ' + kidName(kid, n) : form.kids.length === 1 && !kid.first.trim() ? (on ? 'Added' : 'Add') : kidName(kid, n);
        if (name.textContent !== words) name.textContent = words;
      });
    });
  }

  function renderStep1() { renderWhere(); renderKids(); renderDates(); renderSum(); }

  function pick(input) {
    const kid = form.kids[Number(input.dataset.pick)], list = picksOf(kid), at = list.indexOf(input.value);
    if (input.checked && at < 0) list.push(input.value);
    if (!input.checked && at >= 0) list.splice(at, 1);
    // In the order of the calendar, whatever was ticked first.
    const order = here().sessions.map(s => s.sessionId);
    list.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    top('');
    const first = document.querySelector('[data-pick][aria-invalid]');
    if (first) right(first);
    const note = el('gcNoDates');
    if (note) note.remove();
    markRows();
    renderWhere();
    changed();
  }

  /** A birth date that does not fit a chosen date takes that date off, and says why. */
  function checkYoung(n) {
    const kid = form.kids[n], young = picksOf(kid).map(sessionOf).filter(s => s && tooYoung(kid, s));
    if (!young.length) return;
    kid.picks[st.locationId] = picksOf(kid).filter(id => !young.some(s => s.sessionId === id));
    wrong(el(idOf('kids.' + n + '.birth')), youngWords(kid, n, young[0]));
  }
  function youngWords(kid, n, s) {
    const ages = agesOf(s);
    return (s.weekly ? s.name : KINDS[s.kind].name) + ' is for ' + C.agesWords(ages.shownMin, ages.max).replace(/^A/, 'a') + '. ' + kidName(kid, n) + ' is ' + ageOn(goodBirth(kid), s.from) + ' on ' + P.sayDate(s.from, { weekday: undefined, year: undefined }) + ', so we took that off. Email contact@letsgoninja.com and we will look at it with you.';
  }

  function checkKids() {
    form.kids.forEach((kid, n) => {
      const path = 'kids.' + n + '.';
      if (!kid.first.trim()) wrong(el(idOf(path + 'first')), 'Enter the first name.');
      if (!kid.last.trim()) wrong(el(idOf(path + 'last')), 'Enter the last name.');
      if (!goodBirth(kid)) wrong(el(idOf(path + 'birth')), kid.birth.trim() ? 'Check the birth date. Enter it as month, day, year.' : 'Enter the birth date.');
    });
  }

  function next() {
    if (st.busy) return;
    if (!here()) return;
    clearWrong(el('gcStep1'));
    checkKids();
    if (C.firstWrong(el('gcKids'))) return;
    const n = form.kids.findIndex(kid => !picksOf(kid).length);
    if (n >= 0) {
      let note = el('gcNoDates');
      if (!note) {
        el('gcDates').querySelector('.gc-list, .gp-empty, .party-notice').insertAdjacentHTML('beforebegin', '<p class="gp-note" id="gcNoDates" role="alert"></p>');
        note = el('gcNoDates');
      }
      note.textContent = form.kids.length > 1 ? 'Choose at least one ' + (forClasses() ? 'class' : 'date') + ' for ' + kidName(form.kids[n], n) + ', or remove this child above.' : 'Choose at least one ' + (forClasses() ? 'class' : 'date') + '.';
      const box = document.querySelector('[data-pick="' + n + '"]:not(:disabled)');
      if (box) box.focus({ preventScroll: true });
      note.scrollIntoView({ block: 'center' });
      return;
    }
    history.pushState(null, '', bookAddress() + '#details');
    st.pushed = true;
    goStep(2);
  }

  // --- The total ---

  function cart() {
    const ready = kid => !!(kid.first.trim() && kid.last.trim());
    return {
      locationId: st.locationId,
      buyer: { email: C.emailOk(form.buyer.email) ? form.buyer.email.trim() : '', phone: C.phoneOk(form.buyer.phone) ? form.buyer.phone.trim() : '' },
      children: form.kids.filter(kid => here() && picksOf(kid).length).map(kid => Object.assign({ ref: kid.ref, sessionIds: picksOf(kid).slice(), afterSchool: kid.afterSchool }, ready(kid) ? { first: kid.first.trim(), last: kid.last.trim() } : {}, goodBirth(kid) && ready(kid) ? { birthDate: goodBirth(kid) } : {})),
    };
  }

  /** Something changed that can change the total. The server is asked once the family stops ticking. */
  function changed(now) {
    saveDraft();
    clearTimeout(st.timer);
    const ask = cart();
    st.asking = JSON.stringify(ask);
    st.quoteWords = '';
    if (!ask.children.length) st.quote = null;
    if (!ask.children.length || st.quoteFor === st.asking) { st.asking = ''; renderSum(); return; }
    renderSum();
    st.timer = setTimeout(() => getQuote(ask, st.asking), now ? 0 : 500);
  }

  function getQuote(ask, mine) {
    call('/quote', ask).then(res => {
      if (st.asking !== mine || st.view !== 'form' || st.busy) return;
      st.asking = '';
      if (res && res.status === 200 && res.body.totalCents > 0) {
        st.quote = res.body;
        st.quoteFor = mine;
        renderSum();
        return;
      }
      st.quote = null;
      st.quoteFor = '';
      const code = res && res.body.error && res.body.error.code;
      if (code && res.status !== 429 && res.status < 500) { fix(res).then(words => problem(words)); return; }
      st.quoteWords = code === 'rate_limited' ? res.body.error.message : 'We could not get the total.';
      renderSum();
    });
  }

  function linesHtml(q) {
    const kids = form.kids.filter(kid => q.lines.some(line => line.ref === kid.ref));
    const off = allSame(q.lines, line => line.offWords || ''); // the same early price everywhere is said once
    return kids.map(kid => '<h3 class="gc-who">' + esc(kidName(kid, form.kids.indexOf(kid))) + '</h3><dl class="gp-lines">' + q.lines.filter(line => line.ref === kid.ref).map(line =>
      '<dt>' + esc((KINDS[line.kind] && line.name.trim() === KINDS[line.kind].name ? line.name : C.shortName(line)) + ', ' + line.when.replace(/, \d{4}(?= \(|$)/, '')) + (line.offWords && !off ? '<small>' + esc(line.offWords) + '</small>' : '') + '</dt><dd>' + money(line.cents) + '</dd>').join('') + '</dl>').join('') +
      '<dl class="gp-lines gc-sum">' + (q.taxCents ? '<dt>Tax</dt><dd>' + money(q.taxCents) + '</dd>' : '') + '<dt>Card fee</dt><dd>' + money(q.cardFeeCents) + '</dd><dt class="gp-total">Total</dt><dd class="gp-total">' + money(q.totalCents) + '</dd></dl>' + (off ? '<p class="gp-meta" style="margin-top: 0.5rem;">With ' + esc(off) + '.</p>' : '');
  }
  function notFoundHtml(q) {
    const names = (q.afterSchoolNotFound || []).map(ref => form.kids.find(kid => kid.ref === ref)).filter(Boolean).map(kid => esc(kidName(kid, form.kids.indexOf(kid))));
    if (!names.length) return '';
    return '<p class="gp-note gp-note--ok gc-note">' + (C.emailOk(form.buyer.email) || C.phoneOk(form.buyer.phone)
      ? 'We could not find ' + C.list(names) + ' in After School with this birth date and this email or phone. Check them, or email contact@letsgoninja.com.'
      : 'The After School price is added once you type your email and phone on the next step.') + '</p>';
  }

  /** The total beside the form, at the bottom of a phone, and over the Pay button. */
  function renderSum() {
    const n = places(), q = st.quote, waiting = !!st.asking;
    const again = st.quoteWords ? '<p>' + esc(st.quoteWords) + '</p><button type="button" class="gp-link" data-act="again">Try again</button>' : '';
    const body = !n ? '<p class="gp-quiet">Tick a ' + (forClasses() ? 'class' : 'date') + ' to see the total.</p>' : q ? '<div class="' + (waiting ? 'gc-old' : '') + '">' + linesHtml(q) + '</div>' + notFoundHtml(q) : again || '<p class="gp-quiet">Adding it up</p>';
    el('gcSide').innerHTML = '<h2>Your booking</h2><p class="gp-meta">Go Ninja ' + schoolName(st.locationId) + '</p>' + body +
      (st.step === 1 ? (n ? '<button type="button" class="gp-btn" data-act="next">Continue</button>' : '') : '<button type="button" class="gp-link" data-act="back">Change ' + (forClasses() ? 'classes' : 'dates') + ' or children</button>');
    el('gcSide').hidden = !n && !programOf(here(), st.kind);
    el('gcPrice').innerHTML = body;
    const bar = el('gcBar');
    bar.hidden = st.step !== 1 || !n;
    bar.innerHTML = '<p>' + placesWords() + '<strong aria-live="polite">' + (q && !waiting ? money(q.totalCents) : st.quoteWords ? 'Total on the next page' : 'Adding it up') + '</strong><small>' + (q && !waiting ? 'with the card fee' : '&nbsp;') + '</small></p><button type="button" class="gp-btn" data-act="next">Continue</button>';
    const ready = !!q && !waiting && !st.busy;
    el('gcPay').disabled = !ready;
    el('gcPay').textContent = st.busy ? 'Paying. Keep this page open.' : ready ? 'Pay ' + money(q.totalCents) : waiting ? 'Adding it up' : 'Waiting for the total';
  }

  // --- Step 2 ---

  function clearWrong(box) { Array.from(box.querySelectorAll('[aria-invalid]')).forEach(right); }
  const allNames = kids => C.list(kids.map(kid => kidName(kid, form.kids.indexOf(kid))));


  /** What a child who shares the contacts of the first one still has of its own about who may NOT pick up. */
  const alsoOf = (kid, n) => C.alsoHtml('kids.' + n + '.care', kid.care, form.kids[0].care, kidName(kid, n));
  const alsoRows = kid => C.alsoNot(kid.care, form.kids[0].care).map(p => kid.care.mayNot.indexOf(p)).join();
  /**
   * A name the first child has too is not said twice. When the name of the first child changes, that one
   * counts by itself again, so it has to be on the page again. Only lists with other rows than before are drawn.
   */
  function renderAlso() {
    form.kids.forEach((kid, n) => {
      const box = n && kid.same && el('gcAlso' + n);
      if (!box || box.dataset.rows === alsoRows(kid)) return;
      box.innerHTML = alsoOf(kid, n);
      box.dataset.rows = alsoRows(kid);
    });
  }

  function renderCare(focus) {
    const sharing = form.kids.filter((kid, n) => !n || kid.same);
    el('gcCare').innerHTML = form.kids.map((kid, n) => {
      const path = 'kids.' + n + '.care', name = kidName(kid, n), own = !n || !kid.same;
      return '<section class="gp-card" aria-labelledby="gcCare' + n + '"><h2 id="gcCare' + n + '">About ' + esc(name) + '</h2>' +
        (goodBirth(kid) ? '<p class="gp-meta">Date of birth: ' + esc(kid.birth) + '</p>' : '') + C.allergyHtml(path, kid.care, name) +
        '<label for="' + C.idOf(path + '.medicalNotes') + '"><span>Allergies, dietary restrictions, medications, or medical notes <small>(optional)</small></span><textarea id="' + C.idOf(path + '.medicalNotes') + '" data-bind="' + path + '.medicalNotes" maxlength="1000" rows="2">' + esc(kid.care.medicalNotes || '') + '</textarea></label>' +
        '<p class="gc-help">Tell us anything staff should know while ' + esc(name) + ' is here. Leave this blank if there is nothing to add. You can change it later on your private page.</p>' +
        (n ? C.check('Same emergency contact and pickup people as ' + esc(kidName(form.kids[0], 0)), 'kids.' + n + '.same', kid.same) : '') +
        (own ? C.peopleHtml(path, kid.care, n ? name : allNames(sharing)) : '<div id="gcAlso' + n + '" data-rows="' + alsoRows(kid) + '">' + alsoOf(kid, n) + '</div>') + '</section>';
    }).join('');
    const node = focus && el(focus);
    if (node) node.focus();
  }

  /** Signed words stay signed when the page is drawn again, but not when the words or the children changed. */
  function renderWaiver() {
    const waiver = here() && here().waiver;
    el('gcWaiver').innerHTML = '<h2 id="gcWaiverTitle">Waiver</h2>' + (waiver ? C.waiverHtml(waiver, allNames(form.kids), form.signer) : '<p>You will sign the waiver at the front desk on the first day.</p>');
    const box = el(idOf('signed'));
    if (box) box.checked = form.signed;
  }

  function renderStep2() {
    el('gcChosen').innerHTML = '<p class="gp-when">' + placesWords() + '</p><p>Go Ninja ' + schoolName(st.locationId) + '</p><button type="button" class="gp-link" data-act="back">Change ' + (forClasses() ? 'classes' : 'dates') + ' or children</button>';
    el('gcChosen').setAttribute('aria-label', forClasses() ? 'Your classes' : 'Your dates');
    el('gcBuyer').innerHTML = '<h2 id="gcBuyerTitle">Parent or guardian</h2>' +
      (form.prefilled ? '<p class="gp-note gc-note">We filled this from your family account. Check it, then confirm below.</p>' : '') +
      C.field('Full name', 'buyer.name', form.buyer.name, 'autocomplete="name" maxlength="80"') +
      '<div class="gp-row gp-row--wide">' + C.field('Email', 'buyer.email', form.buyer.email, 'type="email" autocomplete="email" maxlength="120"') + C.field('Mobile phone', 'buyer.phone', form.buyer.phone, 'type="tel" autocomplete="tel" maxlength="24"') + '</div>' +
      '<p class="gc-help">Full name, email, and mobile phone are required so staff can reach you.</p>' +
      (form.prefilled ? C.check('These parent details are right', 'confirmed', form.confirmed) : '');
    renderCare();
    renderWaiver();
    el('gcRefund').innerHTML = C.rulesHtml(here().refund, chosenKinds());
    renderSum();
  }

  function renderSteps() {
    el('gcSteps').innerHTML = [forClasses() ? 'Classes' : 'Dates', 'Details and pay'].map((words, n) => '<li' + (n + 1 === st.step ? ' aria-current="step"' : '') + (n + 1 < st.step ? ' class="gc-done"' : '') + '><span>' + (n + 1) + '</span>' + words + '</li>').join('');
  }

  function goStep(step, quiet) {
    st.step = step;
    el('gcStep1').hidden = step !== 1;
    el('gcStep2').hidden = step !== 2;
    renderSteps();
    el('gcError').innerHTML = '';
    form.signed = false;
    if (step === 1) renderStep1(); else { top(''); renderStep2(); }
    if (st.quoteFor !== JSON.stringify(cart())) changed(true);
    if (quiet) return;
    window.scrollTo(0, 0);
    el('gcTitle').focus({ preventScroll: true });
  }
  function back() {
    if (st.step !== 2 || st.busy) return;
    if (st.pushed) history.back(); // popstate shows step 1
    else { history.replaceState(null, '', bookAddress()); goStep(1); }
  }

  /** What went wrong: next to Pay on step 2, and over everything on step 1. */
  function problem(words, input) {
    lock(false);
    renderSum();
    if (st.step === 1) {
      top(words);
      if (words) window.scrollTo(0, 0);
      return;
    }
    el('gcError').innerHTML = words ? '<p class="gp-note">' + esc(words) + '</p>' : '';
    if (!words) return;
    if (input) { input.focus({ preventScroll: true }); input.scrollIntoView({ block: 'center' }); } else el('gcError').scrollIntoView({ block: 'center' });
  }

  /**
   * A refusal about the dates or the children: the page puts it right as far as it can, asks for the
   * new total, and gives back what to say. Also moves to step 1 when nothing is left to pay for.
   */
  function fix(res) {
    const body = res.body, code = body.error.code, ids = body.sessionIds || [];
    let words = said(res, 'That did not work.');
    if (code === 'already_on') { // only a server from before says this. Now it says to call, with no date.
      (body.places || []).forEach(p => { const kid = form.kids.find(k => k.ref === p.ref); if (kid) kid.picks[st.locationId] = picksOf(kid).filter(id => id !== p.sessionId); });
      return Promise.resolve(after(words + ' We took it off your list.'));
    }
    if (/^(full|not_open|no_price|booking_off)$/.test(code)) {
      return loadLocation(st.locationId).then(() => {
        if (code !== 'full') form.kids.forEach(kid => { kid.picks[st.locationId] = picksOf(kid).filter(id => !ids.includes(id)); });
        const lost = dropGone();
        if (!P.SCHOOLS.some(s => st.at[s.id])) { off(words); return ''; }
        return after(words + (lost ? ' ' + lost : code === 'booking_off' ? '' : ' We took it off your list.'));
      });
    }
    const n = form.kids.findIndex(kid => kid.ref === body.ref);
    const box = { bad_child: 'first', bad_birth_date: 'birth', bad_age: 'birth' }[code];
    if (n >= 0 && box) { goBackTo1(); wrong(el(idOf('kids.' + n + '.' + box)), body.error.message.split(' Call us at')[0]); } // what to do is said above
    else if (code === 'same_twice') goBackTo1();
    return Promise.resolve(words);
  }
  function after(words) {
    if (!places() || form.kids.some(kid => !picksOf(kid).length)) goBackTo1(); else if (st.step === 1) renderStep1(); else renderStep2();
    changed(true);
    return words;
  }
  function goBackTo1() {
    if (st.step === 1) { renderStep1(); return; }
    history.replaceState(null, '', bookAddress());
    st.pushed = false;
    goStep(1, true);
  }

  // --- Paying ---

  const cardBox = id => el(id).value.trim();
  function clearCard() { ['gcPan', 'gcExp', 'gcCvv'].forEach(id => { el(id).value = ''; }); }
  function readCard() {
    const number = cardBox('gcPan').replace(/[ -]/g, '');
    const date = cardBox('gcExp').match(/^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/);
    const month = date ? ('0' + date[1]).slice(-2) : '';
    if (!/^\d{12,19}$/.test(number)) wrong(el('gcPan'), 'Enter the card number.');
    if (!date || Number(month) < 1 || Number(month) > 12) wrong(el('gcExp'), 'Enter it as MM/YY.');
    if (!/^\d{3,4}$/.test(cardBox('gcCvv'))) wrong(el('gcCvv'), 'Enter the security code.');
    if (!/^\d{5}(-\d{4})?$/.test(cardBox('gcZip'))) wrong(el('gcZip'), 'Enter the ZIP code.');
    return { cardNumber: number, month, year: date ? (date[2].length === 2 ? '20' + date[2] : date[2]) : '', cardCode: cardBox('gcCvv'), zip: cardBox('gcZip') };
  }

  let accept = null;
  function loadAccept(environment) {
    accept = accept || new Promise((resolve, reject) => {
      const fail = () => { accept = null; reject(new Error('The card form did not load. Check your connection and try again.')); };
      const script = document.createElement('script');
      script.src = environment === 'live' ? 'https://js.authorize.net/v1/Accept.js' : 'https://jstest.authorize.net/v1/Accept.js';
      script.charset = 'utf-8';
      script.onload = () => {
        // Accept.js loads a second script. Until that one is in, dispatchData only returns an error.
        const stub = window.Accept && window.Accept.dispatchData;
        let tries = 0;
        (function look() {
          if (window.Accept && window.Accept.dispatchData !== stub) { resolve(window.Accept); return; }
          if ((tries += 1) > 100) { fail(); return; }
          setTimeout(look, 100);
        })();
      };
      script.onerror = fail;
      document.head.appendChild(script);
    });
    return accept;
  }
  // The card script is needed only when somebody starts to type a card.
  el('gcPan').addEventListener('focus', () => { const c = st.config[st.locationId]; if (c) loadAccept(c.environment).catch(() => { /* Pay tries again and says so */ }); });

  function token(card) {
    const config = st.config[st.locationId];
    return loadAccept(config.environment).then(Accept => new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('The card form did not answer. Try again.')), 45000);
      Accept.dispatchData({ authData: { clientKey: config.clientKey, apiLoginID: config.apiLoginId }, cardData: card }, out => {
        if (out && out.messages && out.messages.resultCode === 'Ok' && out.opaqueData) { resolve(out.opaqueData); return; }
        const first = out && out.messages && out.messages.message && out.messages.message[0];
        reject(new Error({ E_WC_05: 'That card number is not right.', E_WC_06: 'The expiration date is not right.', E_WC_07: 'The expiration date is not right.', E_WC_08: 'The card has expired.', E_WC_15: 'The security code is not right.' }[first && first.code] || 'The card could not be read. Check it and try again.'));
      });
    }));
  }

  function checkDetails() {
    if (form.buyer.name.trim().length < 2) wrong(el(idOf('buyer.name')), 'Enter the parent or guardian’s full name.');
    if (!C.emailOk(form.buyer.email)) wrong(el(idOf('buyer.email')), 'Enter your email address.');
    if (!C.phoneOk(form.buyer.phone)) wrong(el(idOf('buyer.phone')), 'Enter your mobile phone number with the area code.');
    if (form.prefilled && !form.confirmed) wrong(el(idOf('confirmed')), 'Confirm the parent details we filled in.');
    form.kids.forEach((kid, n) => {
      const path = 'kids.' + n + '.care';
      C.checkAllergies(path, kid.care, kidName(kid, n));
      if (!n || !kid.same) C.checkPeople(path, kid.care); else C.checkAlso(path, kid.care, form.kids[0].care);
    });
    if (here().waiver) {
      if (form.signer.trim().length < 2) wrong(el(idOf('signer')), 'Type your full name.');
      if (!form.signed) wrong(el(idOf('signed')), 'Please read the waiver and check this box.');
    }
    if (!el('gcAgree').checked) wrong(el('gcAgree'), 'Please read this and check the box.');
  }

  function pay() {
    if (st.busy || !st.quote || st.asking) return;
    renderAlso(); // every name that is sent has its boxes on the page
    clearWrong(el('gcStep2'));
    checkDetails();
    const card = readCard();
    const bad = el('gcStep2').querySelector('[aria-invalid]');
    if (bad) { problem('Please fix the marked boxes. Nothing was charged.', bad); return; }
    const quote = st.quote, waiver = here().waiver;
    lock(true);
    el('gcError').innerHTML = '';
    renderSum();
    token(card).then(opaqueData => {
      if (!st.key) st.key = newKey();
      remember(); // before it is sent, so a lost answer can be looked up
      const body = {
        key: st.key, locationId: st.locationId, buyer: { name: form.buyer.name.trim(), email: form.buyer.email.trim(), phone: form.buyer.phone.trim() },
        children: form.kids.map((kid, n) => ({ ref: kid.ref, first: kid.first.trim(), last: kid.last.trim(), birthDate: goodBirth(kid), sessionIds: picksOf(kid).slice(), afterSchool: kid.afterSchool, care: Object.assign(C.careBody(kid.care, n && kid.same ? form.kids[0].care : null), { medicalNotes: String(kid.care.medicalNotes || '').trim() }) })),
        waiver: waiver ? { version: waiver.version, signerName: form.signer.trim(), agreed: true } : undefined,
        agreed: true, expectedTotalCents: quote.totalCents, opaqueData: { dataDescriptor: opaqueData.dataDescriptor, dataValue: opaqueData.dataValue },
      };
      return call('/pay', body, 90000).then(res => (res && res.status < 500 ? answered(res) : lookUp()));
    }, err => problem(err.message + ' Nothing was charged.'));
  }

  /** Which box a refusal of what was typed belongs to. */
  function boxOf(body) {
    const code = body.error.code, n = form.kids.findIndex(kid => kid.ref === body.ref);
    if (n >= 0) {
      const own = 'kids.' + n + '.care.', from = n && form.kids[n].same ? 0 : n, people = 'kids.' + from + '.care.';
      if (code === 'note_too_long' || code === 'full_name_needed') {
        // The name can be one of the child alone, next to the contacts it shares.
        const box = code === 'full_name_needed' ? '.name' : '.note', at = k => form.kids[k].care.mayNot.map(p => p.name.trim().replace(/\s+/g, ' ')).lastIndexOf(body.name);
        return el(idOf(own + 'mayNot.' + at(n) + box)) || el(idOf(people + 'mayNot.' + at(from) + box));
      }
      return el({ allergies_needed: idOf(own + 'allergy') + '-none', say_no_allergies: idOf(own + 'allergies'), emergency_needed: idOf(people + 'emergencyName'), bad_phone: idOf(people + 'emergencyPhone'), bad_people: idOf(people + (form.kids[from].care.pickup.length ? 'pickup.0.name' : 'mayNot.0.name')) }[code] || '');
    }
    return el({ bad_name: idOf('buyer.name'), bad_email: idOf('buyer.email'), bad_phone: idOf('buyer.phone'), must_agree: 'gcAgree', must_sign: idOf('signer'), waiver_changed: idOf('signed') }[code] || '');
  }

  function answered(res, again) {
    const body = res.body;
    const code = body.error && body.error.code;
    if (body.status === 'paid' && body.confirmation) { done(body); return undefined; }
    if (body.status === 'checking') { checking(body); return undefined; }
    if (code === 'key_in_use' && !again) return lookUp(true);
    // A clear no. The next press is a new payment.
    forget();
    if (code === 'payment_being_checked') { clearCard(); earlier(said(res, 'An earlier payment of yours is still being checked. Do not pay again.')); return undefined; }
    if (body.status === 'declined') clearCard();
    const words = said(res, 'That did not go through.');
    if (!form || !el('gcStep2').innerHTML || st.view !== 'form') return begin(words); // this tab was loaded again
    if (/^(full|not_open|no_price|booking_off|already_on|bad_child|bad_birth_date|bad_age|same_twice)$/.test(code)) {
      lock(false);
      return fix(res).then(more => { if (more) problem(more); });
    }
    if (code === 'total_changed' && body.quote && body.quote.totalCents) { st.quote = body.quote; st.quoteFor = JSON.stringify(cart()); }
    if (code === 'waiver_changed' && body.waiver) { here().waiver = body.waiver; form.signed = false; renderWaiver(); }
    const box = code ? boxOf(body) : null;
    if (box) wrong(box, body.error.message);
    problem(words, box);
    return undefined;
  }

  /** The answer never came. Ask what happened before anybody presses Pay again. */
  function lookUp(again) {
    return call('/orders/' + st.key, null, 30000).then(res => {
      if (!res || res.status >= 500 || res.status === 429) { checking(null); return undefined; }
      if (res.status !== 404) return answered(res, again);
      if (st.view !== 'form') return begin(LOST);
      problem(LOST);
      return undefined;
    });
  }

  const HELP = '<p>Email <a href="mailto:contact@letsgoninja.com">contact@letsgoninja.com</a>.</p>';
  function earlier(words) {
    page('earlier', '<h1>An earlier payment is being checked</h1><div class="gp-card"><p class="gp-note" role="alert">' + esc(words) + '</p>' + HELP + '</div>', 'Payment being checked');
  }
  function checking(body) {
    clearCard();
    addressIsOrder();
    const over = st.polls >= 12;
    page('checking', '<h1>Your payment is being checked</h1><div class="gp-card"><p class="gp-note" role="status">' + esc(body ? body.message || 'Your payment is being checked. Do not pay again.' : REACH) + '</p>' +
      (body && body.invoiceNumber ? '<p>Payment number ' + esc(body.invoiceNumber) + '</p>' : '') +
      '<p>' + (over ? 'Keep this page or email contact@letsgoninja.com. Do not pay again.' : 'This page looks again by itself.') + '</p>' +
      '<button type="button" class="gp-btn" data-act="look" style="margin-top: 1rem;">Check again</button></div>', 'Payment being checked');
    if (!over) {
      st.polls += 1;
      const key = st.key;
      setTimeout(() => { if (st.view === 'checking' && st.key === key) lookUp(); }, 5000);
    }
  }

  // --- The confirmation they can keep ---

  function done(body) {
    const c = body.confirmation, key = st.key;
    forget();
    st.key = key;
    dropDraft();
    clearCard();
    addressIsOrder();
    st.confirmation = c;
    const kids = c.children || [];
    const all = kids.flatMap(kid => kid.places || []);
    const on = all.filter(place => place.status === 'on');
    const title = on.length ? 'You are booked' : all.some(place => place.status === 'call') ? 'We have your payment' : 'This booking was taken off';
    const link = String(c.familyLink || '');
    const classes = C.classesOnly(all.map(place => place.kind)), one = classes ? 'class' : 'date';
    page('done', '<h1>' + title + '</h1>' + (c.needsCall ? '<p class="gp-note" role="status">' + esc(c.message || 'Your payment went through, but one ' + one + ' has no spot left. We will call you to choose another ' + one + ' or give the money back.') + '</p>' : '') +
      '<div class="gc-booked">' + kids.map(kid => '<section class="gp-card"><h2>' + esc(kid.first) + '</h2>' + kid.places.map(place => '<div class="gc-place">' + C.placeHtml(place) + '</div>').join('') + (kid.pickupWords && kid.places.some(place => place.status !== 'off') ? '<p class="gp-note gc-note">' + esc(kid.pickupWords) + '</p>' : '') + (kid.places.some(place => place.status !== 'off') ? C.countsHtml(kid) : '') + '</section>').join('') + '</div>' +
      '<section class="gp-card">' + C.whereHtml(c) + ((c.goodToKnow || []).length && on.length ? '<h3>' + (classes ? 'Good to know' : 'What to bring and when to come') + '</h3>' + C.bulletsHtml(c.goodToKnow) : '') + '</section>' +
      (link ? '<section class="gp-card"><h2>Your private page</h2><p>Open it to add pickup people, change allergies' + (here() && !here().waiver ? '' : ', see the waiver') + ', or ask for another ' + one + '. Keep this link for yourself. Everybody who has it can see your booking.</p><p class="gp-url" style="margin-top: 0.625rem;">' + esc(link) + '</p>' +
        '<div class="gp-buttons"><a class="gp-btn" href="' + esc(link.replace(/^https:\/\/goninja\.net/, '')) + '">Open my page</a><button type="button" class="gp-btn gp-btn--plain" data-act="copy" data-link="' + esc(link) + '">Copy link</button></div><p class="gp-said" role="status"></p></section>' : '') +
      C.paidHtml(c) + (c.refundRule ? '<section class="gp-card"><h2>When you get money back</h2>' + C.rulesHtml({ words: c.refundRule, rules: c.refundRules }) + HELP + '</section>' : '') +
      '<div class="gp-buttons"><button type="button" class="gp-btn" data-act="print">Print or save as PDF</button>' + (on.length ? '<button type="button" class="gp-btn gp-btn--plain" data-act="calendar">Add to calendar</button>' : '') + '</div>' +
      '<p class="gp-quiet gp-noprint">Keep the address of this page. It opens this confirmation again.</p>', title);
  }

  /**
   * One event for each date, on the whole day or week, with the times in its name. A weekly class is
   * one event for each class, at its own time on the clock of whoever opens it, never one of eight weeks.
   */
  function calendarFile(c) {
    const text = value => String(value || '').replace(/([\\;,])/g, '\\$1').replace(/\n/g, '\\n');
    const dates = {};
    c.children.forEach(kid => kid.places.filter(p => p.status === 'on').forEach(p => { (dates[p.sessionId] = dates[p.sessionId] || { p, names: [] }).names.push(kid.first); }));
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Go Ninja//Camp//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
    Object.keys(dates).forEach(id => {
      const { p, names } = dates[id], end = new Date(p.to + 'T12:00:00Z');
      end.setUTCDate(end.getUTCDate() + 1);
      const clock = time => String(time || '').replace(/:/g, '').slice(0, 4) + '00';
      if (Array.isArray(p.classDates) && p.classDates.length) {
        p.classDates.forEach((on, n) => {
          const day = on.replace(/-/g, ''), next = new Date(on + 'T12:00:00Z');
          next.setUTCDate(next.getUTCDate() + 1);
          lines.push('BEGIN:VEVENT', 'UID:' + id + '-' + day + '-' + text(c.invoiceNumber) + '@goninja.net', 'DTSTAMP:' + new Date().toISOString().replace(/[-:]|\.\d+/g, ''));
          if (p.start && p.end) lines.push('DTSTART:' + day + 'T' + clock(p.start), 'DTEND:' + day + 'T' + clock(p.end));
          else lines.push('DTSTART;VALUE=DATE:' + day, 'DTEND;VALUE=DATE:' + next.toISOString().slice(0, 10).replace(/-/g, ''), 'TRANSP:TRANSPARENT');
          lines.push('SUMMARY:' + text('Go Ninja ' + p.name + ', ' + C.list(names) + ' (class ' + (n + 1) + ' of ' + p.classDates.length + ')'), 'LOCATION:' + text('Go Ninja, ' + String(c.address || c.school)),
            'DESCRIPTION:' + text((c.goodToKnow || []).join('\n') + '\nEmail contact@letsgoninja.com.'), 'END:VEVENT');
        });
        return;
      }
      lines.push('BEGIN:VEVENT', 'UID:' + id + '-' + text(c.invoiceNumber) + '@goninja.net', 'DTSTAMP:' + new Date().toISOString().replace(/[-:]|\.\d+/g, ''),
        'DTSTART;VALUE=DATE:' + p.from.replace(/-/g, ''), 'DTEND;VALUE=DATE:' + end.toISOString().slice(0, 10).replace(/-/g, ''), 'TRANSP:TRANSPARENT',
        'SUMMARY:' + text('Go Ninja ' + p.name + ', ' + C.list(names) + ', ' + C.span(p.start, p.end)), 'LOCATION:' + text('Go Ninja, ' + String(c.address || c.school)),
        'DESCRIPTION:' + text((c.goodToKnow || []).join('\n') + '\nEmail contact@letsgoninja.com.'), 'END:VEVENT');
    });
    return lines.concat('END:VCALENDAR').map(fold).join('\r\n') + '\r\n';
  }
  /** A calendar line may hold 75 bytes. */
  function fold(line) {
    let out = '', size = 0;
    Array.from(line).forEach(ch => {
      const bytes = new TextEncoder().encode(ch).length;
      if (size + bytes > 74) { out += '\r\n '; size = 1; }
      out += ch;
      size += bytes;
    });
    return out;
  }

  // --- Typing and clicking ---

  const fields = el('gcFields');
  C.bind(fields, () => form, (path, input, type) => {
    const at = path.match(/^kids\.(\d+)\.(\w+)$/), n = at ? Number(at[1]) : -1, what = at ? at[2] : '';
    if (/\.allergy$/.test(path)) C.showAllergies(input);
    if (what === 'same') { renderCare(input.id); saveDraft(); return; }
    if (/^kids\.0\.care\.mayNot\./.test(path)) renderAlso();
    if (what === 'first' && st.step === 1) markRows();
    if (type === 'change' && what === 'birth') {
      if (form.kids[n].birth.trim() && !goodBirth(form.kids[n])) wrong(input, 'Check the birth date. Enter it as month, day, year.');
      checkYoung(n);
      renderWhere();
      markRows();
    }
    // Names, email, and phone can find an After School price.
    if (type === 'change' && (/^(first|last|birth|afterSchool)$/.test(what) || /^buyer\.(email|phone)$/.test(path))) changed(); else saveDraft();
  });
  fields.addEventListener('input', evt => {
    if (!evt.target.dataset.bind && evt.target.type !== 'checkbox') right(evt.target);
    if (/\.birth$/.test(evt.target.dataset.bind || '')) slashes(evt.target, evt);
  }, true);
  fields.addEventListener('change', evt => {
    if (evt.target.dataset.pick) pick(evt.target);
    if (evt.target.id === 'gcAgree') right(evt.target);
  });
  /** "Fix the marked boxes" goes away with the last marked box. */
  const fixed = () => { if (el('gcError').textContent.indexOf('Please fix') === 0 && !el('gcStep2').querySelector('[aria-invalid]')) el('gcError').innerHTML = ''; };
  fields.addEventListener('input', fixed);
  fields.addEventListener('change', fixed);
  fields.addEventListener('submit', evt => { evt.preventDefault(); if (st.step === 1) next(); else pay(); });

  document.addEventListener('click', evt => {
    const node = evt.target.closest('button, a');
    if (!node || st.busy) return;
    const data = node.dataset;
    if (data.school && data.school !== st.locationId) {
      st.locationId = data.school;
      st.quote = null;
      st.quoteFor = '';
      if (!programOf(here(), st.kind) && here()) st.kind = here().programs[0].kind;
      top('');
      moved('[data-school="' + st.locationId + '"]');
    } else if (data.kind && data.kind !== st.kind) {
      st.kind = data.kind;
      moved('[data-kind="' + st.kind + '"]');
    } else if ('kidMore' in data) {
      form.kids.push(newKid(form.kids[form.kids.length - 1].last));
      renderStep1();
      saveDraft();
      el(idOf('kids.' + (form.kids.length - 1) + '.first')).focus();
    } else if (data.drop) {
      form.kids = C.dropKid(form.kids, Number(data.drop));
      renderStep1();
      changed();
      el(idOf('kids.0.first')).focus();
    } else if (C.careClick(evt, form, (path, focus) => renderCare(focus))) {
      saveDraft();
    } else if (data.act === 'next') next();
    else if (data.act === 'back') back();
    else if (data.act === 'again') changed(true);
    else if (data.act === 'look') { node.disabled = true; node.textContent = 'Checking'; lookUp(); }
    else if (data.act === 'print') window.print();
    else if (data.act === 'copy') {
      P.copyText(data.link).then(ok => { node.closest('.gp-card').querySelector('.gp-said').textContent = ok ? 'Copied.' : 'Press and hold the link to copy it.'; });
    } else if (data.act === 'calendar') {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([calendarFile(st.confirmation)], { type: 'text/calendar;charset=utf-8' }));
      link.download = 'go-ninja-camp.ics';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
  });
  function moved(focus) {
    history.replaceState(null, '', bookAddress());
    renderStep1();
    changed(true);
    const node = document.querySelector(focus);
    if (node) node.focus({ preventScroll: true });
  }

  window.addEventListener('popstate', () => {
    if (st.busy) return;
    if (st.view !== 'form') { location.reload(); return; }
    st.pushed = location.hash === '#details';
    goStep(st.pushed ? 2 : 1);
  });

  // --- Start ---

  function begin(message) {
    loading('Loading the dates');
    const wanted = new URLSearchParams(location.search).get('program');
    if (KINDS[wanted]) st.kind = wanted; // the notice names the program they came for
    return Promise.all(P.SCHOOLS.map(s => loadLocation(s.id))).then(() => {
      if (!P.SCHOOLS.some(s => st.at[s.id])) { off(message); return; }
      const query = new URLSearchParams(location.search), saved = stored(DRAFT);
      const known = id => (P.SCHOOLS.some(s => s.id === id) ? id : '');
      const kind = KINDS[query.get('program')] ? query.get('program') : KINDS[saved.kind] ? saved.kind : '';
      // The location somebody asked for, else one where this program is open, else any that is open.
      st.locationId = known(st.locationId) || known(query.get('location')) || known(saved.locationId) || (P.SCHOOLS.find(s => programOf(st.at[s.id], kind)) || P.SCHOOLS.find(s => st.at[s.id])).id;
      st.kind = kind || (here() ? here().programs[0].kind : 'summer_week');
      form = readDraft();
      form.signed = false;
      let lost = dropGone();
      // A camp week is asked for by its first day. Two classes can start on one day, so a class is asked for by itself.
      const date = query.get('date'), one = query.get('class');
      if ((date || one) && here()) {
        const s = here().sessions.find(row => row.kind === st.kind && (one ? row.sessionId === one : row.from === date));
        if (s && !s.full && !form.kids.some(kid => picksOf(kid).includes(s.sessionId))) picksOf(form.kids[0]).push(s.sessionId);
        else if (!s || s.full) lost = (s ? (s.weekly ? dateWords(s) : s.when) + ' is full.' : one ? 'That class is not open for booking.' : 'That date is not open for booking.') + ' Choose another one.' + (lost ? ' ' + lost : '');
      }
      showForm();
      history.replaceState(null, '', bookAddress());
      st.pushed = false;
      return askPrefill().then(data => {
        applyPrefill(data);
        goStep(1, true);
        top([message, lost].filter(Boolean).join(' '));
      });
    });
  }

  const order = (location.hash.match(/^#order=([A-Za-z0-9_-]{16,64})/) || [])[1];
  const saved = stored(SAVED);
  if (order) { // the address of a booking: never the card form unless that payment is known to have failed
    st.key = order;
    st.locationId = saved.locationId || '';
    loading('Loading your booking');
    call('/orders/' + order, null, 30000).then(res => {
      if (!res || res.status >= 500 || res.status === 429) { checking(null); return; }
      if (res.status === 404) {
        forget();
        page('none', '<h1>We cannot find that booking</h1><div class="gp-card"><p>Nothing was charged. Check that you opened the whole address, or email contact@letsgoninja.com.</p><a class="gp-btn" style="margin-top: 1rem;" href="/book-camp">See open dates</a></div>');
        return;
      }
      answered(res);
    });
  } else if (saved.key) { // this tab pressed Pay before: that payment comes first
    st.key = saved.key;
    st.locationId = saved.locationId || '';
    loading('Checking your payment');
    const ask = () => call('/orders/' + st.key, null, 30000);
    // Right after a reload the payment may still be on its way, so a "no such payment" is asked twice.
    ask().then(res => (res && res.status === 404 ? new Promise(next2 => setTimeout(next2, 4000)).then(ask) : res)).then(res => {
      if (!res || res.status >= 500 || res.status === 429) { checking(null); return; }
      if (res.status === 404) { begin('Your last payment did not start. Nothing was charged.'); return; } // the same key is used again
      answered(res);
    });
  } else {
    begin();
  }
})();
