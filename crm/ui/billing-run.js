/* Billing → Billing run. Who the next morning run would charge and why the rest wait, the
   bills a person has to answer for, records to fix, past runs, and the on and off switches.
   Everything comes from /v1/admin/billing. The list is a look ahead: opening it charges
   nobody. Only an owner sees buttons that change something, and the page says a card was
   charged only when the server says so. */
(function (root) {
  var SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  var SHORT_LIST = 40;
  var cells = {}; // name -> { key, state: 'loading' | 'ready' | 'error', body, message }
  var pickedDay = '';
  var opened = {};
  var ask = null; // the open dialog
  var busy = false;
  var cards = {}; // school -> what the check of its saved cards has found so far
  var turningOff = false; // apart from busy, so billing can be turned off while a run is going

  function signedIn(ctx) { return ctx.live && ctx.api && ctx.token ? String(ctx.token() || '') : ''; }
  function messageOf(res, fallback) { return (res && res.body && res.body.error && res.body.error.message) || fallback; }
  function codeOf(res) { return (res && res.body && res.body.error && res.body.error.code) || ''; }
  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? node.value : saved;
  }
  function centsOf(text) {
    var cleaned = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? Math.round(Number(cleaned) * 100) : null;
  }
  function count(n, one, many) { return n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many || one + 's'); }
  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }) : '';
  }
  function clock(iso) {
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); }
  function addDays(iso, days) { return new Date(Date.parse(iso + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10); }
  function schoolName(ctx, id) { var row = ctx.school(id); return (row && row.name) || id; }
  function btn(act, label, attrs, kind) {
    return '<button type="button" class="big' + (kind ? ' ' + kind : '') + '" data-act="' + act + '"' + (attrs || '') + '>' + label + '</button>';
  }

  /** The one school picked at the top, or the only one this login has. */
  function oneSchool(ctx) {
    var picked = ctx.schoolId ? ctx.schoolId() : 'all';
    if (SCHOOLS.indexOf(picked) >= 0) return picked;
    var config = cells.config && cells.config.body;
    return config && config.schools.length === 1 ? config.schools[0].locationId : '';
  }

  /** Loads once for each sign-in and path. A failed load waits for "Try again". */
  function load(ctx, name, path) {
    var key = signedIn(ctx) + '|' + path;
    if (cells[name] && cells[name].key === key) return cells[name];
    var mine = cells[name] = { key: key, state: 'loading', body: null, message: '' };
    ctx.api('/v1/admin/billing/' + path).then(function (res) {
      if (cells[name] !== mine) return;
      var ok = !!(res && res.ok && res.body);
      mine.state = ok ? 'ready' : 'error';
      mine.body = ok ? res.body : null;
      mine.message = ok ? '' : messageOf(res, 'This did not load.');
      ctx.render();
    });
    return mine;
  }
  /** Everything but the switches, which a save answers with. */
  function reload() { cells = { config: cells.config }; if (root.CrmOwnerNumbers) root.CrmOwnerNumbers.reload(); }

  function waiting(ctx, cell, name) {
    if (cell.state === 'loading') return '<p class="quiet" role="status">Loading.</p>';
    return '<p class="note" role="alert">' + ctx.esc(cell.message) + ' <button type="button" class="textbtn" data-act="br-again" data-name="' + name + '">Try again</button></p>';
  }

  /** A heading that opens and closes. What is inside loads when it is opened. */
  function fold(ctx, id, title, inside) {
    var on = opened[id] === true;
    return '<section class="br-fold"><button type="button" class="br-fold-head" data-act="br-fold" data-id="' + ctx.esc(id) + '" aria-expanded="' + on + '"><span>' + ctx.esc(title) + '</span><span aria-hidden="true">' + (on ? '▴' : '▾') + '</span></button>' +
      (on ? '<div class="br-fold-body">' + inside() + '</div>' : '') + '</section>';
  }

  function statusHtml(ctx, view) {
    var paused = view.schools.filter(function (row) { return row.paused; }).map(function (row) { return schoolName(ctx, row.locationId); });
    return (paused.length ? '<div class="note" role="alert"><strong>Payments are paused at ' + ctx.esc(paused.join(', ')) + '.</strong> No card or bank payment goes through there, by itself or at the register.</div>' : '') + tuitionHtml(ctx, view);
  }

  function tuitionHtml(ctx, view) {
    var esc = ctx.esc;
    var on = view.schools.filter(function (row) { return row.on && !row.paused && row.startOn; }).map(function (row) {
      return schoolName(ctx, row.locationId) + (row.startOn && row.startOn > view.nextRun.on ? ' from ' + day(row.startOn) : '');
    });
    if (!view.chargingOn) return '<div class="note" role="note"><strong>Automatic billing is off.</strong> Nobody is charged by itself.</div>';
    if (!on.length) return '<div class="note" role="note"><strong>No school is turned on.</strong> Nobody is charged by itself.</div>';
    return '<div class="note" role="note"><strong>Automatic billing is on for ' + esc(on.join(', ')) + '.</strong> Next run: ' + esc(clock(view.nextRun.at)) + '.</div>';
  }

  var NOT_UNTIL_ON = ' not charged until billing is turned on again.';

  /** A run that stopped before the end. The bills it did not get to are due like before, and not under Needs attention. Shown until another run at that school gets past it. */
  function stopsHtml(ctx) {
    var esc = ctx.esc;
    var cell = load(ctx, 'stops', 'runs?limit=30');
    if (cell.state === 'loading') return '';
    if (cell.state === 'error') return '<p class="note" role="alert">It could not be checked whether the last run stopped early. <button type="button" class="textbtn" data-act="br-again" data-name="stops">Try again</button></p>';
    return (cell.body.stopped || []).map(function (stop) {
      return '<div class="note" role="alert"><strong>The ' + (stop.triggeredBy === 'cron' ? 'morning run' : 'run') + ' on ' + esc(day(stop.runDate)) + ' stopped early' + (stop.locationId ? ' at ' + esc(schoolName(ctx, stop.locationId)) : '') + '.</strong> ' + esc(stop.text) +
        (stop.notReached ? ' ' + count(stop.notReached, 'payment was', 'payments were') + ' not reached. ' + (stop.turnedOff ? (stop.notReached === 1 ? 'It is' : 'They are') + NOT_UNTIL_ON
          : (stop.notReached === 1 ? 'It waits' : 'They wait') + ' for the next run, under Who would be charged.') : '') + '</div>';
    }).join('');
  }

  /** The same card as on Today, from what this page has loaded. The next run is read once more only when another day is picked below. */
  function morningHtml(ctx, config) {
    if (!root.CrmOwnerNumbers) return '';
    var on = config.body.nextRun.on;
    var school = oneSchool(ctx);
    var shown = dayShown(config.body);
    return root.CrmOwnerNumbers.morningHtml(ctx, { config: config, runs: load(ctx, 'stops', 'runs?limit=30'), next: load(ctx, shown !== on ? 'next' : 'preview', 'preview?on=' + on + (school ? '&location=' + school : '')) });
  }

  function families(lines) {
    var by = {};
    var order = [];
    lines.forEach(function (line) {
      var key = line.familyId || line.scheduleId;
      if (!by[key]) { by[key] = []; order.push(by[key]); }
      by[key].push(line);
    });
    return order.sort(function (a, b) { return String(a[0].memberNames).localeCompare(String(b[0].memberNames)); });
  }

  /** "$180.00 (Referral: free payment)" or "a $20.00 credit" */
  function creditWord(ctx, line) { return line.creditLabel ? ctx.money(line.creditCents) + ' (' + line.creditLabel + ')' : 'a ' + ctx.money(line.creditCents) + ' credit'; }

  function amounts(ctx, line) {
    return (line.creditCents ? ctx.money(line.tuitionCents + line.creditCents) + ' less ' + creditWord(ctx, line) : ctx.money(line.tuitionCents)) + (line.feeCents ? ' + ' + ctx.money(line.feeCents) + ' card fee' : '');
  }

  /** Two payers, two payments. A payer who cannot be charged owes their own share, and nobody else does. */
  function sharesHtml(ctx, shares) {
    return '<ul class="br-why">' + shares.map(function (share) {
      return '<li>' + ctx.esc(share.name + ': ' + (share.method ? ctx.money(share.totalCents) + ' · ' + share.method.label : ctx.money(share.amountCents) + ' is not charged. ' + (share.reasonText || ''))) + '</li>';
    }).join('') + '</ul>';
  }

  function familyHtml(ctx, lines) {
    var esc = ctx.esc;
    var total = lines.reduce(function (sum, line) { return sum + line.totalCents; }, 0);
    return '<div class="card br-family">' + lines.map(function (line) {
      return '<div class="split"><strong>' + esc(line.memberNames || 'Member not known') + '</strong><strong class="tabular">' + esc(ctx.money(line.totalCents)) + '</strong></div>' +
        '<div class="meta">' + esc([schoolName(ctx, line.locationId), line.planName, 'due ' + day(line.dueOn), line.billOn && line.billOn !== line.dueOn ? 'moved to ' + day(line.billOn) : '', line.kind === 'retry' ? 'trying again' : '', amounts(ctx, line)].filter(Boolean).join(' · ')) + '</div>' +
        (line.split ? sharesHtml(ctx, line.split.shares) : '<div class="meta">' + esc([line.share ? line.share.name + '’s share' : '', line.method ? line.method.label : ''].filter(Boolean).join(' · ')) + '</div>');
    }).join('') + (lines.length > 1 ? '<div class="split br-family-total"><span class="meta">Family total</span><strong class="tabular">' + esc(ctx.money(total)) + '</strong></div>' : '') + '</div>';
  }

  function chargesHtml(ctx, lines, id) {
    var groups = families(lines);
    var all = opened[id] === true || groups.length <= SHORT_LIST;
    return (all ? groups : groups.slice(0, SHORT_LIST)).map(function (group) { return familyHtml(ctx, group); }).join('') +
      (all ? '' : '<button type="button" class="textbtn" data-act="br-fold" data-id="' + id + '">Show all ' + groups.length + ' families</button>');
  }

  var OTHER = 'That payment was for something else';
  /** The GymDesk payment that closes a bill, or that is a question on it, and a way to say it was not tuition. A bill due later is not under Needs attention yet, so its question is answered here. */
  function tookHtml(ctx, line) {
    var view = cells.config && cells.config.body;
    var asked = (line.gymdeskPaid || []).length > 0;
    if (!asked && (line.reason !== 'gymdesk_payment' || (line.action !== 'settle' && line.status !== 'settled'))) return '';
    var took = line.gymdeskTook;
    return (took ? '<span class="meta">' + ctx.esc('GymDesk took ' + ctx.money(took.cents) + ' for ' + day(took.on) + (took.words ? ', ' + took.words : '')) + '</span>' : '') +
      (view && view.canAct ? '<button type="button" class="textbtn" data-act="br-ask" data-kind="not_tuition" data-id="' + ctx.esc(line.scheduleId) + '" data-due="' + ctx.esc(line.dueOn) + '">' + OTHER + '</button>' : '');
  }

  function byReason(ctx, id, lines) {
    var groups = {};
    lines.forEach(function (line) { var why = line.reasonText || 'Not due.'; (groups[why] = groups[why] || []).push(line); });
    return Object.keys(groups).sort(function (a, b) { return groups[b].length - groups[a].length; }).map(function (why) {
      return fold(ctx, id + ':' + why, why + ' (' + groups[why].length + ')', function () {
        return groups[why].map(function (line) {
          return '<div class="br-line"><strong>' + ctx.esc(line.memberNames || 'Member not known') + '</strong><span class="meta">' +
            ctx.esc([schoolName(ctx, line.locationId), 'due ' + day(line.dueOn), line.creditCents ? ctx.money(line.tuitionCents + line.creditCents) + ' less ' + creditWord(ctx, line) : ctx.money(line.tuitionCents), line.until ? 'until ' + day(line.until) : ''].filter(Boolean).join(' · ')) + '</span>' + tookHtml(ctx, line) + '</div>';
        }).join('');
      });
    }).join('');
  }

  function tile(label, value) { return '<div class="kpi"><span>' + label + '</span><strong>' + value + '</strong></div>'; }

  function dayShown(view) {
    if (pickedDay) return pickedDay;
    var runs = cells.stops;
    var left = runs && runs.state === 'ready' && runs.body.today && (runs.body.today.continuing || runs.body.today.leftoverCount);
    return left ? today() : view.nextRun.on;
  }

  function previewHtml(ctx, view) {
    var esc = ctx.esc;
    var on = dayShown(view);
    var school = oneSchool(ctx);
    var cell = load(ctx, 'preview', 'preview?on=' + on + (school ? '&location=' + school : ''));
    var head = '<h2>Who would be charged</h2><div class="card br-day"><label>Day<input id="br-day" type="date" min="' + today() + '" max="' + addDays(today(), 60) + '" value="' + esc(typed('br-day', on)) + '"></label>' +
      btn('br-day', 'Show this day') + '</div>';
    if (cell.state !== 'ready') return head + waiting(ctx, cell, 'preview');
    var body = cell.body;
    var totals = body.totals;
    var of = function (actions) { return body.lines.filter(function (line) { return actions.indexOf(line.action) >= 0; }); };
    var charges = of(['charge', 'split', 'share']).filter(function (line) { return line.totalCents > 0; });
    var unready = of(['split']).filter(function (line) { return !line.totalCents; });
    var blocks = {};
    charges.forEach(function (line) {
      if (line.blockedText) blocks[schoolName(ctx, line.locationId) + ': ' + line.blockedText] = true;
    });
    var none = (body.gymdeskPaymentsNone || []).map(function (id) { return schoolName(ctx, id); });
    var through = Object.keys(body.gymdeskPaymentsThrough || {}).map(function (id) { return schoolName(ctx, id) + ' ' + day(body.gymdeskPaymentsThrough[id]); });
    return head + '<p class="lede">' + esc(day(body.on)) + ' · ' + (school ? esc(schoolName(ctx, school)) : 'All your schools') + ' · looked up ' + esc(clock(body.asOf)) +
      ' <button type="button" class="textbtn" data-act="br-again" data-name="preview">Look again</button></p>' +
      '<div class="kpis">' + tile('Would be charged', totals.chargeCount.toLocaleString('en-US')) + tile('Total', esc(ctx.money(totals.totalCents))) +
      tile('Not charged', totals.skippedCount.toLocaleString('en-US')) + tile('Needs a decision', totals.decisionCount.toLocaleString('en-US')) + '</div>' +
      (totals.chargeCount ? '<p class="meta">' + esc(ctx.money(totals.tuitionCents)) + ' tuition and ' + esc(ctx.money(totals.feeCents)) + ' in card fees.</p>' : '') +
      (totals.creditCents ? '<p class="meta">Credits take ' + esc(ctx.money(totals.creditCents)) + ' off.' + (totals.coveredCount ? ' ' + count(totals.coveredCount, 'payment') + (totals.coveredCount === 1 ? ' is' : ' are') + ' covered whole, with no charge.' : '') + '</p>' : '') +
      (Object.keys(blocks).length ? '<div class="note" role="note"><strong>' + (totals.readyCount ? 'Some of these will not be charged.' : 'None of these will be charged as things are now.') + '</strong><ul class="br-why"><li>' + Object.keys(blocks).map(esc).join('</li><li>') + '</li></ul></div>' : '') +
      runButton(ctx, view, body, school) +
      (charges.length ? fold(ctx, 'who', 'Show who (' + count(families(charges).length, 'family', 'families') + ')', function () { return chargesHtml(ctx, charges, 'all-charges'); }) : '<p class="quiet">Nobody would be charged on this day.</p>') +
      (unready.length ? '<h3>Split bills with nobody to charge</h3><p class="meta">Each share goes on the list of unpaid shares.</p>' + chargesHtml(ctx, unready, 'all-unready') : '') +
      (totals.decisionCount ? '<h3>Needs a decision first</h3>' + byReason(ctx, 'decide', of(['decide', 'no_method'])) : '') +
      (totals.skippedCount ? '<h3>Not charged</h3>' + byReason(ctx, 'skip', of(['skip', 'settle'])) : '') +
      (through.length ? '<p class="meta">Newest GymDesk payment in the CRM: ' + esc(through.join(', ')) + '. The CRM does not know what GymDesk took after its last load.</p>' : '') +
      (none.length ? '<p class="meta">No GymDesk payment is in the CRM for ' + esc(none.join(', ')) + '.</p>' : '');
  }

  function runButton(ctx, view, body, school) {
    if (!view.canAct || !view.chargingOn || body.on !== today() || !body.totals.readyCount) return '';
    if (!school) return '<p class="meta">To charge these now, pick one school at the top.</p>';
    return btn('br-ask', 'Charge ' + count(body.totals.readyCount, 'payment') + ' now, ' + ctx.esc(ctx.money(body.totals.readyCents)), ' data-kind="run"', 'primary br-run');
  }

  /** A bill that was tried goes by its own id. One that was not goes by its billing schedule and date. */
  function findBill(id, tried, due) {
    var body = cells.attention && cells.attention.body;
    if (!body) return null;
    var row = (tried ? body.items : body.waiting).filter(function (item) { return tried ? item.id === id : item.scheduleId === id && item.dueOn === due; })[0];
    return row ? { id: id, tried: tried, row: row } : null;
  }

  /** The other bills the same payment had closed. */
  function openToo(others) {
    if (!others || !others.length) return '';
    return ' Also open again, under Needs attention: ' + others.map(function (bill) { return (bill.memberNames || 'Member not known') + ', due ' + day(bill.dueOn); }).join('; ') + '.';
  }

  /** A payment somebody said was for something else. */
  function findOther(ref) {
    var list = (cells.attention && cells.attention.body && cells.attention.body.notTuition) || [];
    var row = list.filter(function (one) { return one.ref === ref; })[0];
    return row ? { id: row.scheduleId, tried: false, row: row } : null;
  }

  /** Any bill on the page a GymDesk payment is on: waiting, looked ahead at, or in a past run. */
  function findPaid(id, due) {
    var lists = [];
    Object.keys(cells).forEach(function (name) {
      var body = cells[name] && cells[name].body;
      if (body) lists.push(name === 'attention' ? body.items.concat(body.waiting) : name === 'preview' || name.slice(0, 4) === 'run:' ? body.lines : []);
    });
    var row = [].concat.apply([], lists).filter(function (line) { return line.scheduleId === id && line.dueOn === due; })[0];
    return row ? { id: id, tried: false, row: row } : null;
  }

  /** A plan GymDesk replaced. One press bills the right one, and the student keeps the same billing day. */
  function pickHtml(ctx, view, pick) {
    var esc = ctx.esc;
    var stop = !pick.simple;
    return '<div class="card"><strong>' + esc(pick.memberNames || 'Member not known') + '</strong><div class="meta">' + esc(schoolName(ctx, pick.locationId)) + '</div>' +
      '<p><strong>Which plan is right?</strong> GymDesk changed this student’s plan. Nobody is billed for either one until ' + (view.canAct ? 'you pick' : 'an owner picks') + '.</p>' +
      pick.plans.map(function (plan) {
        return '<div class="split"><div><strong>' + esc(plan.planName) + '</strong><div class="meta">' + esc([plan.goneSince ? 'Not in GymDesk since ' + day(plan.goneSince) : 'In GymDesk now', plan.nextBillOn ? 'next bill ' + day(plan.nextBillOn) : ''].filter(Boolean).join(' · ')) + '</div></div>' +
          '<strong class="tabular">' + esc(ctx.money(plan.amountCents)) + '</strong></div>' +
          (view.canAct ? '<div class="profile-actions">' + btn('br-ask', esc((stop ? 'Stop ' : 'Bill ') + plan.planName), ' data-kind="' + (stop ? 'stop_duplicate' : 'use_plan') + '" data-pick="1" data-id="' + esc(plan.scheduleId) + '"', plan.goneSince || stop ? '' : 'primary') + '</div>' : '');
      }).join('') +
      (stop ? '<p class="meta">Look at the bills of both plans before you stop one.</p>' : '') +
      '<div class="profile-actions">' + (view.canAct ? btn('br-ask', 'Bill both plans', ' data-kind="keep_both" data-pick="1" data-id="' + esc(pick.plans[pick.plans.length - 1].scheduleId) + '"') : '') +
      (pick.memberId ? btn('open', 'Open profile', ' data-id="' + esc(pick.memberId) + '"') : '') + '</div></div>';
  }

  /** Canceled here, and GymDesk still has the student on a plan the CRM does not know. */
  function canceledHtml(ctx, view, row) {
    var esc = ctx.esc;
    return '<div class="card"><div class="split"><strong>' + esc(row.memberNames || 'Member not known') + '</strong><strong class="tabular">' + esc(ctx.money(row.amountCents)) + '</strong></div>' +
      '<div class="meta">' + esc([schoolName(ctx, row.locationId), row.planName, row.canceledOn ? 'canceled here ' + day(row.canceledOn) : 'canceled here', row.nextBillOn && row.gymdeskCharges !== false ? 'next GymDesk bill ' + day(row.nextBillOn) : ''].filter(Boolean).join(' · ')) + '</div>' +
      '<p><strong>Did this student leave?</strong> The student is canceled here, but GymDesk still has this plan. Nobody is billed here.</p>' +
      '<p class="meta">' + (row.gymdeskCharges === false ? '' : 'If the student left, stop the plan in GymDesk too, or the family is still charged there. ') + 'If the student is back, open the profile and reactivate the student. The next GymDesk load brings this plan in.</p>' +
      '<div class="profile-actions">' + (view.canAct ? btn('br-ask', 'Leave canceled', ' data-kind="leave_canceled" data-pick="1" data-id="' + esc(row.scheduleId) + '"') : '') +
      btn('open', 'Open profile', ' data-id="' + esc(row.memberId) + '"') + '</div></div>';
  }

  function findPlan(id) {
    var found = null;
    ((cells.attention && cells.attention.body && cells.attention.body.canceledButListed) || []).forEach(function (row) {
      if (row.scheduleId === id) found = { id: id, tried: false, pick: { plans: [] }, row: { memberNames: row.memberNames, locationId: row.locationId, planName: row.planName, gymdeskCharges: row.gymdeskCharges, tuitionCents: row.amountCents, dueOn: row.nextBillOn, openPayments: [] } };
    });
    ((cells.attention && cells.attention.body && cells.attention.body.plansToPick) || []).forEach(function (pick) {
      pick.plans.forEach(function (plan) {
        if (plan.scheduleId !== id) return;
        found = { id: id, tried: false, pick: pick, row: { memberNames: pick.memberNames, locationId: pick.locationId, planName: plan.planName, tuitionCents: plan.amountCents, dueOn: plan.nextBillOn, openPayments: [] } };
      });
    });
    return found;
  }

  /** Everything known about why the bill waits. What GymDesk shows is never left out for a shorter note. */
  function whyHtml(ctx, row) {
    return (row.reasonText ? '<p class="note">' + ctx.esc(row.reasonText) + '</p>' : '') + (row.note && row.note !== row.reasonText ? '<p class="note">' + ctx.esc(row.note) + '</p>' : '');
  }

  function paymentPick(ctx, label, payments, none) {
    var esc = ctx.esc;
    return '<label>' + label + '<select id="br-payment"><option value="">Pick one</option>' + payments.map(function (pay) {
      var value = pay.source + ':' + pay.ref;
      return '<option value="' + esc(value) + '"' + (typed('br-payment', '') === value ? ' selected' : '') + '>' + esc(ctx.money(pay.cents) + ' on ' + day(pay.on) + (pay.status ? ', ' + pay.status + ' in GymDesk' : '')) + '</option>';
    }).join('') + (none ? '<option value="none"' + (typed('br-payment', '') === 'none' ? ' selected' : '') + '>None of these</option>' : '') + '</select></label>';
  }

  /** The payments a bill waits for that GymDesk has not finished with, and whether there are others beside them. */
  function gymdeskOpen(row) { return row.gymdeskShows ? row.gymdeskShows.rows.map(function (pay) { return { source: 'gymdesk', ref: pay.ref, status: pay.status, cents: pay.cents, on: pay.on }; }) : []; }
  /** Everything of GymDesk's the page shows for a bill, open or paid. A charge sends it back, so the server knows what the person saw. */
  function gymdeskSeen(row) {
    return gymdeskOpen(row).map(function (pay) { return { ref: pay.ref, status: pay.status }; })
      .concat((row.gymdeskPaid || []).map(function (pay) { return { ref: pay.ref, status: 'paid' }; }));
  }
  function othersOpen(row) {
    var refs = gymdeskOpen(row).map(function (pay) { return pay.ref; });
    return row.openPayments.some(function (pay) { return pay.source !== 'gymdesk' || refs.indexOf(pay.ref) < 0; });
  }

  /** Payments saved here that nobody said the payer of. They can go on one payer's share of a split bill. */
  function placeable(row) {
    if (!row.split || ['partial_payment', 'payment_month_unclear', 'paid_ahead'].indexOf(row.reason) < 0) return [];
    return (row.openPayments || []).filter(function (pay) { return pay.source === 'ledger'; });
  }

  /** `older`: this member has an older open bill. Only the oldest one can be answered. */
  function billHtml(ctx, view, row, tried, older) {
    var esc = ctx.esc;
    var unclear = tried && row.status === 'unconfirmed';
    var attrs = function (kind) { return ' data-kind="' + kind + '" data-id="' + esc(tried ? row.id : row.scheduleId) + '" data-due="' + esc(row.dueOn) + '" data-tried="' + (tried ? '1' : '') + '"'; };
    var actions = '';
    if (older) actions = '';
    else if (view.canAct && unclear) actions = btn('br-ask', 'It went through', attrs('went_through')) + btn('br-ask', 'It did not go through', attrs('did_not'));
    else if (view.canAct && row.reason === 'two_schedules') actions = btn('br-ask', 'Stop this schedule', attrs('stop_duplicate'));
    else if (view.canAct && row.reason === 'plan_replaced') actions = btn('br-ask', 'Stop this plan', attrs('stop_duplicate')) + btn('br-ask', 'Bill both plans', attrs('keep_both'));
    else if (view.canAct) {
      var closes = tried || (row.membershipId && row.nextOn);
      // Said once already, and it was not so. Then the charge comes first.
      var again = row.reason === 'gymdesk_gave_up' && !!row.chargeNow;
      var theirs = row.gymdeskShows && closes ? btn('br-ask', 'GymDesk collected it', attrs('gymdesk_paid'), again ? '' : 'primary') : '';
      actions = (row.reason === 'second_plan' ? btn('br-ask', 'Both plans are right', attrs('both_right'), 'primary') : '') + (placeable(row).length ? btn('br-ask', 'Put a payment on a share', attrs('place')) : '') + (again ? '' : theirs) +
        (row.chargeNow ? btn('br-ask', !row.chargeNow.totalCents ? 'Open both shares' : row.gymdeskShows ? 'Charge it here, ' + esc(ctx.money(row.chargeNow.totalCents)) : 'Charge ' + esc(ctx.money(row.chargeNow.totalCents)) + ' now', attrs('charge'), row.reason === 'second_plan' || (row.gymdeskShows && !again) ? '' : 'primary') : '') + (again ? theirs : '') +
        ((row.gymdeskPaid || []).length ? btn('br-ask', OTHER, ' data-kind="not_tuition" data-id="' + esc(row.scheduleId) + '" data-due="' + esc(row.dueOn) + '"') : '') +
        (closes && (!row.gymdeskShows || othersOpen(row)) ? btn('br-ask', 'Already paid', attrs('paid')) : '') +
        (tried || row.gymdeskShows || row.canMove === false ? '' : btn('br-ask', 'Move to another day', attrs('move_to'))) +
        (closes ? btn('br-ask', 'Do not collect', attrs('waive')) : '');
    }
    if (view.canAct && row.noMethod === 'choose_lvlup_card' && row.scheduleId) actions = btn('br-ask', 'Choose which to charge', attrs('lvlup_card'), 'primary') + actions;
    if (row.memberId) actions += btn('open', row.noMethod === 'no_default_method' ? 'Choose the default' : 'Open profile', ' data-id="' + esc(row.memberId) + '"');
    return '<div class="card"><div class="split"><strong>' + esc(row.memberNames || 'Member not known') + '</strong><strong class="tabular">' + esc(ctx.money(row.totalCents)) + '</strong></div>' +
      '<div class="meta">' + esc([schoolName(ctx, row.locationId), row.planName, 'due ' + day(row.dueOn), row.creditCents ? 'after a ' + ctx.money(row.creditCents) + ' credit' : '', row.paidCents ? ctx.money(row.paidCents) + ' is paid already' : '', tried ? row.methodLabel : ''].filter(Boolean).join(' · ')) + '</div>' +
      (row.split ? sharesHtml(ctx, row.split.shares) : '') + '<p>' + esc(row.reasonText || '') + (tried && !row.needsStaff && row.retryOn ? (gymdeskSeen(row).length ? ' Waits for an answer about GymDesk.' : ' Next try ' + esc(day(row.retryOn)) + '.') : '') + '</p>' +
      (row.otherPlans && row.otherPlans.length ? '<p class="meta">The other plan is ' + esc(row.otherPlans.map(function (other) { return other.planName; }).join(' and ')) + '. If one is wrong, open the profile and cancel it.</p>' : '') +
      (row.note && row.note !== row.reasonText ? '<p class="meta">' + esc(row.note) + '</p>' : '') +
      (older && view.canAct ? '<p class="meta">Answer the older bill first.</p>' : '') +
      (unclear ? '<p class="meta">Invoice number ' + esc(row.invoiceNumber) + '</p>' : '') +
      '<div class="profile-actions">' + actions + '</div></div>';
  }

  /** GymDesk took a payment for a month that was already paid here, or during a hold. */
  function twiceHtml(ctx, row) {
    var esc = ctx.esc;
    var head = '<div class="card"><div class="split"><strong>' + esc(row.memberNames || 'Member not known') + '</strong><strong class="tabular">' + esc(ctx.money(row.gymdeskCents)) + '</strong></div>';
    var open = (row.memberId ? '<div class="profile-actions">' + btn('open', 'Open profile', ' data-id="' + esc(row.memberId) + '"') + '</div>' : '') + '</div>';
    if (row.hold) {
      return head + '<div class="meta">' + esc([schoolName(ctx, row.locationId), 'on hold from ' + day(row.hold.startOn) + (row.hold.endOn ? ' to ' + day(row.hold.endOn) : '')].filter(Boolean).join(' · ')) + '</div>' +
        '<p>Paid during a hold. GymDesk took ' + esc(ctx.money(row.gymdeskCents)) + ' on ' + esc(day(row.gymdeskOn)) + '.</p>' +
        '<p class="meta">Stop GymDesk for this family. Then give that payment back, or use it for the next bill. The next bill here waits until somebody looks.</p>' + open;
    }
    return head +
      '<div class="meta">' + esc([schoolName(ctx, row.locationId), 'due ' + day(row.dueOn)].filter(Boolean).join(' · ')) + '</div>' +
      '<p>Paid twice. ' + (row.chargedCents ? esc(ctx.money(row.chargedCents)) + ' was ' + (row.paidAtDesk ? 'paid at the desk' : 'charged here') : 'A credit of ' + esc(ctx.money(row.creditCents)) + ' covered this month') + ', and GymDesk took ' + esc(ctx.money(row.gymdeskCents)) + ' on ' + esc(day(row.gymdeskOn)) + '.</p>' +
      '<p class="meta">Stop GymDesk for this family and give ' + (row.chargedCents ? 'one payment' : 'the payment or the credit') + ' back. The next bill here waits until somebody looks.</p>' + open;
  }

  function attentionHtml(ctx, view) {
    var school = oneSchool(ctx);
    var cell = load(ctx, 'attention', 'attention' + (school ? '?location=' + school : ''));
    var head = '<h2>Needs attention</h2>';
    if (cell.state !== 'ready') return head + waiting(ctx, cell, 'attention');
    var untried = function (row) {
      return billHtml(ctx, view, row, false, cell.body.waiting.some(function (other) { return other.scheduleId === row.scheduleId && other.dueOn < row.dueOn; }));
    };
    var twice = cell.body.paidTwice || [];
    var other = cell.body.notTuition || [];
    var picks = cell.body.plansToPick || [];
    var inPick = function (row) { return picks.some(function (pick) { return pick.plans.some(function (plan) { return plan.scheduleId === row.scheduleId; }); }); };
    var atDesk = cell.body.waiting.filter(function (row) { return row.reason === 'pays_in_person'; });
    var bills = cell.body.items.map(function (row) { return billHtml(ctx, view, row, true); })
      .concat(cell.body.waiting.filter(function (row) { return row.reason !== 'pays_in_person' && !inPick(row); }).map(untried));
    bills = picks.map(function (pick) { return pickHtml(ctx, view, pick); })
      .concat((cell.body.canceledButListed || []).map(function (row) { return canceledHtml(ctx, view, row); }), bills);
    return head + (view.canAct || !bills.length ? '' : '<p class="meta">Only an owner of every school can charge or close these.</p>') +
      (bills.length ? bills.join('') : twice.length ? '' : '<p class="quiet">Nothing is waiting for you.</p>') + twice.map(function (row) { return twiceHtml(ctx, row); }).join('') +
      (atDesk.length ? fold(ctx, 'at-desk', 'Pays by cash or check (' + atDesk.length + ')', function () {
        return atDesk.map(untried).join('');
      }) : '') +
      (other.length ? fold(ctx, 'not-tuition', 'GymDesk payments that were for something else (' + other.length + ')', function () {
        return '<p class="meta">Somebody said these were not tuition, so they pay no bill. If that is wrong, take it back.</p>' + other.map(function (row) {
          return '<div class="br-line"><strong>' + ctx.esc(row.memberNames || 'Member not known') + '</strong><span class="meta">' +
            ctx.esc([schoolName(ctx, row.locationId), 'GymDesk took ' + ctx.money(row.cents) + ' for ' + day(row.on) + (row.words ? ', ' + row.words : ''), 'said by ' + (row.by || 'staff') + ' on ' + day(row.saidOn) + (row.note ? ', ' + row.note : '')].join(' · ')) + '</span>' +
            (view.canAct ? '<button type="button" class="textbtn" data-act="br-ask" data-kind="tuition_after_all" data-id="' + ctx.esc(row.ref) + '">It was for tuition</button>' : '') + '</div>';
        }).join('');
      }) : '');
  }

  function preflightHtml(ctx) {
    var school = oneSchool(ctx);
    var cell = load(ctx, 'preflight', 'preflight' + (school ? '?location=' + school : ''));
    if (cell.state !== 'ready') return waiting(ctx, cell, 'preflight');
    var found = cell.body.checks.filter(function (check) { return check.count; });
    if (!found.length) return '<p class="quiet">Nothing to fix.</p>';
    return '<p class="meta">Fix these before turning a school on. Each one could charge somebody the wrong amount, or not at all.</p>' + found.map(function (check) {
      return fold(ctx, 'check:' + check.id, check.title + ' (' + check.count + ')', function () {
        return check.rows.map(function (row) {
          return '<div class="br-line"><strong>' + ctx.esc(row.memberNames || 'Member not known') + '</strong><span class="meta">' + ctx.esc([schoolName(ctx, row.locationId), row.detail].filter(Boolean).join(' · ')) + '</span>' +
            (row.memberId ? '<button type="button" class="textbtn" data-act="open" data-id="' + ctx.esc(row.memberId) + '">Open profile</button>' : '') + '</div>';
        }).join('') + (check.count > check.rows.length ? '<p class="meta">The first ' + check.rows.length + ' are shown.</p>' : '');
      });
    }).join('');
  }

  var FOUND = [
    ['not_found', 'Authorize.net has no record of these', 'They cannot be charged. Ask the family to add a payment method again.'],
    ['expired', 'Expired by the next bill', 'Ask the family for a new card, or for the new date.'],
    ['unreadable', 'Could not be read', 'Authorize.net did not answer for these. Check again before you call anybody.'],
  ];

  /** Every saved card and bank account at one school, looked up at Authorize.net. It never charges. */
  function cardsHtml(ctx) {
    var esc = ctx.esc;
    var id = oneSchool(ctx);
    var html = '<p class="meta">This looks up each saved card and bank account at Authorize.net and saves its last four numbers and expiry date here. Nobody is charged, and nothing changes at Authorize.net.</p>';
    if (!id) return html + '<p>Pick one school at the top first.</p>';
    var mine = cards[id];
    var data = ' data-id="' + esc(id) + '"';
    if (!mine) return html + btn('br-cards', 'Check saved cards at ' + esc(schoolName(ctx, id)), data, 'primary');
    var where = mine.checked.toLocaleString('en-US') + ' of ' + count(mine.total, 'saved method') + ' checked';
    // Nothing found at all says something about the account, not about each family.
    var none = mine.checked > 2 && !mine.found;
    var silent = none && mine.rows.every(function (row) { return row.problem === 'unreadable'; });
    html += '<p role="status"><strong>' + esc(mine.total || mine.done ? where + '.' : 'Starting.') + '</strong>' + (mine.done ? ' ' + (mine.rows.length ? count(mine.rows.length, 'needs', 'need') + ' a look.' : mine.total ? 'All of them are good.' : 'No saved methods here.') : mine.running ? mine.stop ? ' Stopping…' : ' Checking…' : ' Stopped.') + '</p>' +
      (mine.message ? '<p class="note" role="alert">' + esc(mine.message) + '</p>' : '') +
      (silent ? '<p class="note"><strong>Authorize.net did not answer.</strong> Try again later. Do not turn this school on until this check works.</p>'
        : none ? '<p class="note"><strong>None of them could be found.</strong> That points to the school’s account or to the cards brought over from GymDesk, not to the families. Do not call the families, and do not turn this school on until it is fixed.</p>' : '') +
      '<div class="profile-actions">' + (mine.running ? btn('br-cards-stop', 'Stop', data + (mine.stop ? ' disabled' : '')) : (mine.done ? '' : btn('br-cards-more', 'Go on', data, 'primary')) + btn('br-cards', mine.done ? 'Check again' : 'Start over', data)) + '</div>' +
      FOUND.map(function (kind) {
        // Each batch comes sorted by itself. The soonest bill of them all is called first.
        var rows = mine.rows.filter(function (row) { return row.problem === kind[0]; }).sort(function (a, b) {
          return (a.nextBillOn || '9').localeCompare(b.nextBillOn || '9') || String(a.names || '').localeCompare(String(b.names || ''));
        });
        return rows.length ? '<h3>' + kind[1] + ' (' + rows.length + ')</h3>' + (none ? '' : '<p class="meta">' + kind[2] + '</p>') + rows.map(function (row) {
          return '<div class="br-line"><strong>' + esc(row.names || 'No active student here') + '</strong><span class="meta">' + esc([row.method, row.expires ? 'expires ' + row.expires : '', row.nextBillOn ? 'next bill ' + day(row.nextBillOn) : 'no next bill'].filter(Boolean).join(' · ')) + '</span>' +
            (row.memberId ? '<button type="button" class="textbtn" data-act="open" data-id="' + esc(row.memberId) + '">Open profile</button>' : '') + '</div>';
        }).join('') : '';
      }).join('') + (mine.noExpiry ? '<p class="meta">Authorize.net did not give an expiry date for ' + count(mine.noExpiry, 'card') + '.</p>' : '');
    return html;
  }

  /** One small batch after another, until it is done, stopped, or refused. `after` is where the last one ended. */
  function checkCards(ctx, id) {
    var mine = cards[id];
    mine.running = true;
    mine.stop = false;
    mine.message = '';
    ctx.render();
    var step = function () {
      ctx.api('/v1/admin/billing/card-check', { method: 'POST', body: { locationId: id, after: mine.after } }).then(function (res) {
        if (cards[id] !== mine) return;
        if (!(res && res.ok && res.body)) {
          mine.running = false;
          mine.message = messageOf(res, 'No answer came back. Press Go on to pick up where it stopped.');
        } else {
          mine.total = res.body.total;
          mine.checked = res.body.before + res.body.checked;
          mine.found += res.body.found;
          mine.noExpiry += res.body.noExpiry;
          mine.rows = mine.rows.concat(res.body.problems);
          mine.after = res.body.next;
          mine.done = !res.body.next;
          mine.running = !mine.done && !mine.stop && !!signedIn(ctx);
        }
        // Only its own part of the page is drawn again. Somebody may be typing on another screen by now.
        var box = document.getElementById('br-cards');
        if (box) box.innerHTML = cardsHtml(ctx);
        if (mine.running) step();
      });
    };
    step();
  }

  var DID = {
    charged: 'Charged', declined: 'Declined', unconfirmed: 'No clear answer', error: 'Not sent', leftover: 'Waits for the next run', planned: 'Would be charged',
    settled: 'Already paid', skipped: 'Not charged', decision: 'Needs a decision', missing_profile: 'No saved payment method', opened: 'Nobody could be charged',
  };

  /** What happened to each payer of one bill. */
  function doneText(ctx, share) { return (share.payerName || share.name || 'Payer') + ': ' + (share.status === 'decision' ? 'Not charged' : DID[share.status] || share.status) + ', ' + ctx.money(share.totalCents || share.tuitionCents || 0) + (share.reasonText ? '. ' + share.reasonText : ''); }
  function doneHtml(ctx, shares) { return '<ul class="br-why">' + shares.map(function (share) { return '<li>' + ctx.esc(doneText(ctx, share)) + '</li>'; }).join('') + '</ul>'; }

  function runResult(ctx, run) {
    if (run.mode !== 'live') return 'A look only. Nobody was charged.';
    return [
      count(run.chargedCount, 'payment') + ' charged, ' + ctx.money(run.chargedCents),
      run.partPaidCount ? count(run.partPaidCount, 'split bill') + ' part paid' : '', run.declinedCount ? run.declinedCount + ' declined' : '', run.unconfirmedCount ? run.unconfirmedCount + ' with no clear answer' : '',
      run.errorCount ? run.errorCount + ' not sent' : '', run.leftoverCount ? run.leftoverCount + (/turned_off/.test(run.errorSummary || '') ? ' not reached' : /out_of_time/.test(run.errorSummary || '') ? ' still to charge' : ' left for the next run') : '',
    ].filter(Boolean).join(' · ');
  }

  /** What the box says after a run: what happened, why it stopped, and where each bill is now. */
  function runDone(ctx, run) {
    var stops = run.stops || [];
    var off = stops.filter(function (stop) { return stop.turnedOff; });
    var paused = /out_of_time/.test(run.errorSummary || '') || stops.some(function (stop) { return stop.continuing; });
    var left = paused && !off.length ? 'The run is continuing. The ones still to charge go on the next timer.'
      : !stops.length ? 'The ones left wait for the next run.'
      : !off.length ? 'The ones not reached wait for the next run, under Who would be charged.'
      : off.length === stops.length ? 'The ones not reached are' + NOT_UNTIL_ON
      : paused ? 'Where billing was turned off, the ones not reached are' + NOT_UNTIL_ON + ' The others continue on the next timer.'
      : 'Where billing was turned off, the ones not reached are' + NOT_UNTIL_ON + ' The others wait for the next run, under Who would be charged.';
    // One that could not be saved is not on any list. It is due like before.
    var unsaved = (run.lines || []).filter(function (line) { return line.status === 'error' && line.reason === 'not_saved'; }).length;
    var failed = run.declinedCount + run.errorCount - unsaved;
    return [
      runResult(ctx, run) + '.',
      stops.length ? (stops.every(function (stop) { return stop.continuing; }) ? '' : 'The run stopped early. ') + stops.map(function (stop) { return stop.text; }).filter(function (text, at, all) { return all.indexOf(text) === at; }).join(' ') : '',
      failed ? (run.declinedCount === failed ? 'The declined ones are' : 'The ones that did not go through are') + ' under Needs attention.' : '',
      run.unconfirmedCount ? 'The ones with no clear answer are under Needs attention. They may have gone through. Look them up in Authorize.net first.' : '',
      run.leftoverCount ? left : '',
      unsaved ? 'What could not be saved is looked at again by the next run.' : '',
    ].filter(Boolean).join(' ');
  }

  function runsHtml(ctx) {
    var cell = load(ctx, 'runs', 'runs');
    if (cell.state !== 'ready') return waiting(ctx, cell, 'runs');
    var esc = ctx.esc;
    if (!cell.body.runs.length) return '<p class="quiet">No runs yet.</p>';
    return cell.body.runs.map(function (run) {
      var name = 'run:' + run.id;
      var open = opened[name] === true;
      var lines = '';
      if (open) {
        var one = load(ctx, name, 'runs/' + encodeURIComponent(run.id));
        lines = one.state !== 'ready' ? waiting(ctx, one, name) : one.body.lines.map(function (line) {
          return '<div class="br-line"><strong>' + esc(line.memberNames || 'Member not known') + '</strong><span class="meta">' +
            esc([DID[line.status] || line.status, ctx.money(line.totalCents), 'due ' + day(line.dueOn), schoolName(ctx, line.locationId), line.payerName ? line.payerName + '’s share' : '', line.reasonText].filter(Boolean).join(' · ')) + '</span>' + tookHtml(ctx, line) +
            (line.shares ? doneHtml(ctx, line.shares) : '') + '</div>';
        }).join('') || '<p class="quiet">Nobody was due.</p>';
      }
      return '<div class="card"><div class="split"><strong>' + esc(day(run.runDate)) + '</strong><span class="meta">' + (run.triggeredBy === 'cron' ? 'Morning run' : 'Started by ' + esc(run.actorEmail || 'staff')) + '</span></div>' +
        '<p>' + esc(runResult(ctx, run)) + '</p>' + (run.errorText ? '<p class="note">' + esc(run.errorText) + '</p>' : '') +
        (run.finishedAt ? '' : '<p class="meta">This run did not finish.</p>') +
        '<button type="button" class="textbtn" data-act="br-fold" data-id="' + esc(name) + '" aria-expanded="' + open + '">' + (open ? 'Hide' : 'Show who') + '</button>' + lines + '</div>';
    }).join('');
  }

  /** Who the first run would change. It is on the page before the button that starts it. */
  function finishHtml(ctx, config) {
    var esc = ctx.esc;
    var cell = load(ctx, 'changes', 'membership-changes');
    var rows = cell.state === 'ready' ? cell.body.changes : [];
    var list = cell.state !== 'ready' ? waiting(ctx, cell, 'changes')
      : !rows.length ? '<p class="meta">Nobody is waiting right now.</p>'
      : fold(ctx, 'changes', (config.finishMemberships ? 'Next morning: ' : 'Waiting now: ') + count(rows.length, 'change'), function () {
        return rows.map(function (row) {
          return '<div class="card"><strong>' + esc(row.names || 'No student on file') + '</strong><div class="meta">' + esc(schoolName(ctx, row.locationId) + ' · ' + (row.kind === 'cancel' ? 'cancels, set for ' : 'hold ended ') + day(row.on)) + '</div>' +
            (row.staying ? '<p class="note">' + esc(row.staying) + ' stays on hold until staff look. This hold is not why the student is on hold.</p>' : '') + '</div>';
        }).join('');
      });
    return '<div class="card"><div class="split"><strong>End holds and cancellations on their day</strong><span class="badge' + (config.finishMemberships ? ' ok' : '') + '">' + (config.finishMemberships ? 'On' : 'Off') + '</span></div>' +
      '<p class="meta">Each morning, students whose hold is over go back to active, and memberships whose cancel date came end. Where automatic billing is on, a student back from a hold is billed again on the next bill date.</p>' + list +
      (config.finishMemberships ? btn('br-finish-off', 'Turn off', busy ? ' disabled' : '') : cell.state === 'ready' ? btn('br-ask', 'Turn on', ' data-kind="finish"') : '') + '</div>';
  }

  /** Go Ninja paid from a card saved at LVLUP. Which families that is comes with the question, before it is turned on. */
  function ninjaHtml(ctx, config) {
    var on = config.goninjaUsesLvlupCard;
    return '<div class="card"><div class="split"><strong>Go Ninja can use a card saved at LVLUP</strong><span class="badge' + (on ? ' ok' : '') + '">' + (on ? 'On' : 'Off') + '</span></div>' +
      '<p class="meta">When a family has no card or bank account at Go Ninja that works, their Go Ninja payments are charged to the one saved at their LVLUP school. The money goes to that LVLUP account. Reports and receipts still say Go Ninja. LVLUP never uses a card saved at Go Ninja.</p>' +
      '<div class="profile-actions br-row">' + btn('br-ask', on ? 'See the families' : 'See the families and turn on', ' data-kind="ninja_card"') + (on ? btn('br-ninja-off', 'Turn off', busy ? ' disabled' : '') : '') + '</div></div>';
  }

  /** The next 40 days, by family. */
  function ninjaList(ctx) {
    var esc = ctx.esc;
    var look = ask.look;
    if (!look) return ask.message ? '' : '<p class="quiet" role="status">Looking for the families.</p>';
    var limits = look.schools.filter(function (row) { return row.dayCapCents != null; }).map(function (row) { return { name: schoolName(ctx, row.locationId), cents: row.dayCapCents }; })
      .concat(look.accounts.filter(function (row) { return row.dayCapCents != null; }).map(function (row) { return { name: row.name, cents: row.dayCapCents }; }));
    return '<p><strong>' + (look.familyCount ? count(look.familyCount, 'family', 'families') + ', ' + esc(ctx.money(look.totalCents)) + ' due by ' + esc(day(look.through)) + '.' : 'No family has a Go Ninja payment that would use this by ' + esc(day(look.through)) + '.') + '</strong></p>' +
      look.accounts.map(function (row) { return '<p>' + esc(ctx.money(row.totalCents)) + ' goes to the account of ' + esc(row.name) + '.' + (row.paused ? ' Payments are paused there, so nothing is charged until they start again.' : '') + '</p>'; }).join('') +
      (limits.length ? '<p class="note">A payment has to fit in the daily limit of both schools: ' + esc(limits.map(function (row) { return row.name + ' ' + ctx.money(row.cents); }).join(', ')) + '.' +
        (look.accounts.some(function (row) { return row.dayCapCents != null; }) ? ' These payments use up part of the LVLUP limit, so an LVLUP family’s own payment can wait until the next morning. Raise that limit first if it is close.' : '') + '</p>' : '') +
      (look.chooseCount ? '<p class="note">For ' + count(look.chooseCount, 'family', 'families') + ' you have to choose which LVLUP card pays. Nothing is charged for them until you choose one below.</p>' : '') +
      (look.families.length ? '<div class="br-scroll">' + look.families.map(function (row) {
        return '<div class="card"><div class="split"><strong>' + esc(row.memberNames || 'Member not known') + '</strong><strong class="tabular">' + esc(ctx.money(row.dueCents)) + '</strong></div><div class="meta">' +
          esc([schoolName(ctx, row.locationId), row.firstOn ? 'from ' + day(row.firstOn) : '', count(row.count, 'payment')].filter(Boolean).join(' · ')) + '</div><div class="split br-pays"><span>' + esc(row.methodLabel || 'You have to choose which card.') + '</span>' +
          (row.choices > 1 || (row.choices && !row.methodLabel) ? '<button type="button" class="textbtn" data-act="br-ask" data-kind="lvlup_card" data-list="1" data-id="' + esc(row.scheduleId) + '">' + (row.methodLabel ? 'Change' : 'Choose') + '</button>' : '') + '</div></div>';
      }).join('') + '</div>' : '');
  }

  /** An LVLUP school whose saved cards can pay for Go Ninja. */
  function carriesNinja(id) { return cells.config.body.config.goninjaUsesLvlupCard === true && id.slice(0, 7) !== 'goninja'; }

  /** Under "Pause all payments?": what stops at Go Ninja. The button never waits for the count. */
  function ninjaStops(ctx) {
    if (!carriesNinja(ask.id)) return '';
    var rows = ask.look ? ask.look.families.filter(function (row) { return row.account === ask.id; }) : [];
    var sum = function (key) { return rows.reduce(function (total, row) { return total + row[key]; }, 0); };
    if (ask.look && !rows.length) return '<p>No Go Ninja payment due by ' + ctx.esc(day(ask.look.through)) + ' uses a card saved here.</p>';
    return '<p class="note"><strong>Go Ninja payments on cards saved here stop too.</strong> ' + (ask.look
      ? 'That is ' + count(sum('count'), 'payment') + ' of ' + count(new Set(rows.map(function (row) { return row.familyId; })).size, 'family', 'families') + ', ' + ctx.esc(ctx.money(sum('dueCents'))) + ', due by ' + ctx.esc(day(ask.look.through)) + '. '
      : ask.looked ? 'How many could not be read. ' : 'Counting them. ') + 'On the day one is due it is listed under Needs attention.</p>';
  }

  function ninjaChoices(ctx) {
    var esc = ctx.esc;
    if (!ask.methods) return ask.message ? '' : '<p class="quiet" role="status">Loading the cards.</p>';
    return '<p>This family has no card at Go Ninja that works. Which one at LVLUP pays for Go Ninja? If they change their default card at that school later, the new default is used. If no card at that school works any more, you are asked again. No other LVLUP school is charged.</p><fieldset class="wallet-choices"><legend>Charge Go Ninja payments to</legend>' + ask.methods.map(function (method) {
      return '<label><input type="radio" name="br-lvlup" data-act="br-lvlup" data-id="' + esc(method.id) + '"' + (ask.pick === method.id ? ' checked' : '') + '> ' + esc(method.label) + '</label>';
    }).join('') + '</fieldset><p class="meta">Nothing is charged now. Ask the family first.</p>';
  }

  function settingsHtml(ctx, view) {
    var esc = ctx.esc;
    var config = view.config;
    var mainOn = config.enabled && !config.dryRun;
    var html = '';
    if (view.canChangeAll) {
      html += '<div class="card"><div class="split"><strong>Automatic billing, every school</strong><span class="badge' + (mainOn ? ' ok' : '') + '">' + (mainOn ? 'On' : 'Off') + '</span></div>' +
        '<p class="meta">While this is off, nobody is charged at any school. While it is on, each school below still needs to be on.</p>' +
        (mainOn && !view.chargingOn ? '<p class="note">Card charging is turned off for the whole CRM, so nobody is charged.</p>' : '') +
        (mainOn || config.finishMemberships ? '' : '<p class="note">Turn on "End holds and cancellations on their day" below first.</p>') +
        (mainOn ? btn('br-off', 'Turn off now', ' data-id=""') : btn('br-ask', 'Turn on', ' data-kind="start" data-id=""')) + '</div>' +
        '<div class="card br-form"><label>Try a declined card again after this many days<input id="br-retry" inputmode="numeric" autocomplete="off" value="' + esc(typed('br-retry', config.retryDays.join(', '))) + '"></label>' +
        '<label>Ask first when a bill is more than this many days late<input id="br-late" inputmode="numeric" autocomplete="off" value="' + esc(typed('br-late', String(config.maxDaysLate))) + '"></label>' +
        btn('br-save-main', 'Save', busy ? ' disabled' : '') + '</div>';
    }
    if (view.canChangeAll) html += finishHtml(ctx, config) + ninjaHtml(ctx, config);
    return html + view.schools.map(function (row) {
      var id = row.locationId;
      var cap = row.dayCapCents == null ? '' : (row.dayCapCents / 100).toFixed(2);
      var words = row.on ? (row.startOn ? 'On' : 'No start date') : 'Off';
      return '<div class="card br-form"><strong>' + esc(schoolName(ctx, id)) + '</strong>' +
        '<div class="split"><span>Monthly tuition by itself</span><span class="badge' + (words === 'On' ? ' ok' : '') + '">' + words + '</span></div>' +
        (view.canAct ? '<label>First day the CRM bills here<input id="br-start-' + id + '" type="date" value="' + esc(typed('br-start-' + id, row.startOn || '')) + '"></label>' +
          '<label>Most to charge in one day, in dollars<input id="br-cap-' + id + '" inputmode="decimal" autocomplete="off" placeholder="No limit" value="' + esc(typed('br-cap-' + id, cap)) + '"></label>' +
          '<div class="profile-actions">' + btn('br-save-school', 'Save', ' data-id="' + id + '"' + (busy ? ' disabled' : '')) +
          (row.on ? btn('br-off', 'Turn off now', ' data-id="' + id + '"') : btn('br-ask', 'Turn on', ' data-kind="start" data-id="' + id + '"')) + '</div>'
          : '<div class="meta">' + esc([row.startOn ? 'Starts ' + day(row.startOn) : 'No start date', cap ? 'Up to $' + cap + ' a day' : ''].filter(Boolean).join(' · ')) + '</div>') +
        '<div class="split"><span>All card and bank payments, the register too</span><span class="badge' + (row.paused ? '' : ' ok') + '">' + (row.paused ? 'Paused' : 'Not paused') + '</span></div>' +
        (view.canAct ? btn('br-ask', row.paused ? 'Start payments again' : 'Pause all payments', ' data-kind="' + (row.paused ? 'unpause' : 'pause') + '" data-id="' + id + '"') : '') + '</div>';
    }).join('');
  }

  function page(ctx) {
    var html = '<h1>Billing run</h1><p class="lede">Monthly tuition the CRM collects by itself each morning.</p>';
    if (!signedIn(ctx)) return html + '<p class="quiet">Sign in to see this.</p>';
    var cell = load(ctx, 'config', 'config');
    if (cell.state !== 'ready') return html + waiting(ctx, cell, 'config');
    var view = cell.body;
    return html + '<div class="br-page">' + stopsHtml(ctx) + morningHtml(ctx, cell) + statusHtml(ctx, view) + WEBSITE_CANCELS + (root.CrmSplitUnpaid ? root.CrmSplitUnpaid.pageHtml(ctx) : '') + attentionHtml(ctx, view) + previewHtml(ctx, view) +
      fold(ctx, 'preflight', 'Records to fix', function () { return preflightHtml(ctx); }) +
      (view.canAct ? fold(ctx, 'cards', 'Check saved cards', function () { return '<div id="br-cards">' + cardsHtml(ctx) + '</div>'; }) : '') +
      fold(ctx, 'runs', 'Past runs', function () { return runsHtml(ctx); }) +
      fold(ctx, 'settings', view.canAct ? 'Turn billing on or off' : 'Billing settings', function () { return settingsHtml(ctx, view); }) + '</div>';
  }

  /* ---- Dialogs ---- */

  var TITLES = {
    gymdesk_paid: 'GymDesk collected it?', not_tuition: 'Was it for something else?', tuition_after_all: 'Was it for tuition after all?', charge: 'Charge this bill now?', went_through: 'It went through', did_not: 'It did not go through?', paid: 'Already paid', waive: 'Do not collect this bill?',
    move_to: 'Move to another day', stop_duplicate: 'Stop this billing schedule?', keep_both: 'Bill both plans?', use_plan: 'Bill this plan?', both_right: 'Are both plans right?', leave_canceled: 'Leave this student canceled?', run: 'Charge these now?', start: 'Turn on automatic billing',
    pause: 'Pause all payments?', finish: 'End holds and cancellations each morning?', ninja_card: 'Go Ninja can use a card saved at LVLUP', lvlup_card: 'Which card pays for Go Ninja?', unpause: 'Start payments again?', place: 'Whose payment was it?',
  };

  function noteField(ctx, label) {
    return '<label>' + label + '<input id="br-note" maxlength="300" autocomplete="off" value="' + ctx.esc(typed('br-note', '')) + '"></label>';
  }

  var WEBSITE_CANCELS = '<p class="note">Cancellations come by email. Enter each one here or the family is still charged. Older website requests are on the classic dashboard.</p>';

  function startHtml(ctx) {
    var esc = ctx.esc;
    var first = ask.first;
    if (!first) return ask.message ? '' : '<p class="quiet" role="status">Working out the first run.</p>';
    var problems = first.schools.filter(function (row) { return row.problemText; });
    return (first.schools.length ? '' : '<p>No school is turned on, so nobody would be charged yet.</p>') +
      first.schools.map(function (row) {
        return '<div class="card"><div class="split"><strong>' + esc(schoolName(ctx, row.locationId)) + '</strong><strong class="tabular">' + esc(ctx.money(row.totalCents)) + '</strong></div>' +
          '<div class="meta">First run ' + esc(day(row.on)) + ' · ' + count(row.chargeCount, 'payment') + '</div>' +
          (row.problemText ? '<p class="note">' + esc(row.problemText) + '</p>' : '') +
          (row.gymdeskOld ? '<p class="note">Nobody here is charged until a GymDesk export made on the start date or later is loaded with all payments.</p>' : '') + '</div>';
      }).join('') +
      WEBSITE_CANCELS + '<p><strong>The first run would charge ' + count(first.chargeCount, 'payment') + ', ' + esc(ctx.money(first.totalCents)) + ' in all.</strong> After that it runs every morning. Turn off automatic payments for these families in GymDesk first, or they pay twice.</p>' +
      (first.lines.length ? '<div class="br-scroll">' + families(first.lines).map(function (group) { return familyHtml(ctx, group); }).join('') + '</div>' : '') +
      // For the main switch, a school with a problem is left out and the rest can start.
      (problems.length && ask.id ? '' : '<label>Type the total to turn it on<input id="br-total" inputmode="decimal" autocomplete="off" placeholder="' + esc((first.totalCents / 100).toFixed(2)) + '" value="' + esc(typed('br-total', '')) + '"></label>');
  }

  /** Under "Charge these now?" once the run has started, because the page behind it cannot be reached. */
  function stopButton(ctx) {
    var view = cells.config && cells.config.body;
    if (!busy || !view) return '';
    var all = view.canChangeAll;
    if (all ? !view.chargingOn : !view.schools.some(function (row) { return row.locationId === ask.id && row.on; })) return '';
    return btn('br-off', turningOff ? 'Turning off…' : 'Stop, and turn off ' + (all ? 'automatic billing' : ctx.esc(schoolName(ctx, ask.id))), ' data-id="' + (all ? '' : ask.id) + '"' + (turningOff ? ' disabled' : ''));
  }

  function dialog(ctx) {
    if (!ask || !signedIn(ctx)) return '';
    var esc = ctx.esc;
    var row = ask.target && ask.target.row;
    var off = busy ? ' disabled' : '';
    var body = '';
    var go = '';
    if (ask.done) body = '<p role="status">' + esc(ask.done) + '</p>';
    else if (ask.kind === 'place') {
      body = '<label>Payment<select id="br-payment">' + placeable(row).map(function (pay) {
        return '<option value="' + esc(pay.ref) + '"' + (typed('br-payment', '') === pay.ref ? ' selected' : '') + '>' + esc(ctx.money(pay.cents) + ' on ' + day(pay.on)) + '</option>';
      }).join('') + '</select></label><label>Who paid it?<select id="br-payer"><option value="">Pick one</option>' + row.split.shares.map(function (share) {
        return '<option value="' + share.slot + '"' + (typed('br-payer', '') === String(share.slot) ? ' selected' : '') + '>' + esc(share.name + ', share ' + ctx.money(share.amountCents)) + '</option>';
      }).join('') + '</select></label><p class="meta">It goes on that person’s share of this bill. Nothing is charged now, and the other share stays open.</p>';
      go = 'Put it on their share';
    } else if (ask.kind === 'charge' && !row.chargeNow.totalCents) {
      body = '<p>Neither payer can be charged by card for this bill now. This opens both shares and puts them on the list of unpaid shares, so staff can collect them.</p>' + sharesHtml(ctx, row.split.shares);
      go = 'Open both shares';
    } else if (ask.kind === 'charge') {
      body = '<p><strong>Charge ' + esc(ctx.money(row.chargeNow.totalCents)) + ' to ' + esc(row.chargeNow.methodLabel) + '?</strong></p><p class="meta">' + esc(amounts(ctx, row.chargeNow)) + '</p>' +
        whyHtml(ctx, row);
      if (row.gymdeskShows) body += '<p>If GymDesk collects it too, the family pays twice. Cancel it in GymDesk first.</p>';
      go = 'Charge ' + esc(ctx.money(row.chargeNow.totalCents));
    } else if (ask.kind === 'gymdesk_paid') {
      var open = gymdeskOpen(row);
      body = whyHtml(ctx, row) + (open.length > 1 ? paymentPick(ctx, 'Which GymDesk payment was it?', open) : '') +
        '<p>Only say this after you saw in GymDesk that the payment went through. This closes the bill here. If GymDesk\'s payments are loaded later and this one has changed to a word like declined or returned, the bill comes back to this list with the next morning run, for up to 90 days after it was due. It is not charged by itself then.</p>';
      go = 'Close this bill';
    } else if (ask.kind === 'not_tuition') {
      var paid = row.gymdeskPaid || [];
      body = (paid.length > 1 ? paymentPick(ctx, 'Which payment was for something else?', paid.map(function (pay) { return { source: 'gymdesk', ref: pay.ref, cents: pay.cents, on: pay.on }; })) : '') +
        '<p>Say this for a down payment, a booking, a uniform, or anything else that was not tuition. The payment then never counts for tuition again, for anybody in the family.</p>' +
        '<p>The tuition is still owed. A bill that is still on its normal day is charged by the next morning run, if the family has a saved card or bank account. Any other bill stays under Needs attention until an owner answers it. A bill this payment closed already comes back there too, also one of a brother or sister. Nothing is charged now.</p>' + noteField(ctx, 'What was it for? (you can leave this empty)');
      go = 'It was for something else';
    } else if (ask.kind === 'tuition_after_all') {
      body = '<p>GymDesk took ' + esc(ctx.money(row.cents)) + ' for ' + esc(day(row.on)) + '. It counts for tuition again, for the whole family.</p>' +
        '<p>A bill it pays is closed by the next morning run, or waits for an answer under Needs attention. If a bill was charged here since, the page says that the month was paid twice. Nothing is charged or given back now.</p>' + noteField(ctx, 'Note (you can leave this empty)');
      go = 'It was for tuition';
    } else if (ask.kind === 'went_through') {
      body = '<p>Find invoice ' + esc(row.invoiceNumber) + ' in Authorize.net and copy its transaction ID.</p><label>Transaction ID<input id="br-txn" inputmode="numeric" autocomplete="off" value="' + esc(typed('br-txn', '')) + '"></label>';
      go = 'Save as paid';
    } else if (ask.kind === 'did_not') {
      body = '<p>Only say this after you looked for invoice ' + esc(row.invoiceNumber) + ' in Authorize.net and it is not there, or it was declined. If it did go through, the family could pay twice.</p>';
      go = 'It did not go through';
    } else if (ask.kind === 'paid') {
      body = (row.openPayments.length ? paymentPick(ctx, 'Which payment was it?', row.openPayments, true) : '') + noteField(ctx, 'How was it paid?') +
        '<p class="meta">This closes the bill. It does not record money. To record cash or a check, do that first.</p>';
      go = 'Close this bill';
    } else if (ask.kind === 'waive') {
      var since = row.paidSinceCents || 0;
      var stays = (row.paidCents || 0) + since;
      body = '<p>Nobody will be asked for ' + esc(ctx.money(row.totalCents - since)) + '. ' + (stays ? 'The ' + esc(ctx.money(stays)) + ' that is paid already stays with this bill. ' : '') + 'The next bill is not changed.' + (row.creditCents ? ' The ' + esc(ctx.money(row.creditCents)) + ' credit goes back on the account.' : '') + '</p>' + noteField(ctx, 'Why?');
      go = 'Do not collect';
    } else if (ask.kind === 'move_to') {
      body = '<label>Bill on<input id="br-move" type="date" min="' + today() + '" value="' + esc(typed('br-move', today())) + '"></label>' + noteField(ctx, 'Why? (you can leave this empty)') + '<p class="meta">This changes the billing day for good. Later bills are counted from the new day. Any other bill due before then is not collected.</p>';
      go = 'Move it';
    } else if (ask.kind === 'stop_duplicate') {
      body = '<p>' + esc([row.planName, ctx.money(row.tuitionCents), 'due ' + day(row.dueOn)].filter(Boolean).join(' · ')) + '</p><p>This member has two billing schedules. Stop the wrong one, and the other keeps billing.</p>' + noteField(ctx, 'Why this one?');
      go = 'Stop this schedule';
    } else if (ask.kind === 'use_plan') {
      var others = ask.target.pick.plans.filter(function (plan) { return plan.scheduleId !== ask.target.id; }).map(function (plan) { return plan.planName; });
      body = '<p>From now on the student is billed ' + esc(ctx.money(row.tuitionCents)) + ' for ' + esc(row.planName) + '. The next bill is ' + esc(day(row.dueOn)) + '.</p><p>' + esc(others.join(' and ')) + ' is stopped here. Holds, payments, and a last day that were saved stay. Nothing is charged now.</p>' + noteField(ctx, 'Note (you can leave this empty)');
      go = 'Bill ' + esc(row.planName);
    } else if (ask.kind === 'leave_canceled') {
      body = '<p>The student stays canceled and is not billed here. This is not asked again.</p>' + (row.gymdeskCharges === false ? '' : '<p>This does not stop GymDesk. Stop ' + esc(row.planName) + ' there too, or the family is still charged.</p>') + noteField(ctx, 'Note (you can leave this empty)');
      go = 'Leave canceled';
    } else if (ask.kind === 'both_right') {
      body = '<p>' + esc([row.planName].concat(row.otherPlans.map(function (other) { return other.planName; })).join(' and ')) + '</p><p>The student is billed for both from now on, and this is not asked again. Nothing is charged now.</p>' + noteField(ctx, 'Note (you can leave this empty)');
      go = 'Bill both plans';
    } else if (ask.kind === 'keep_both') {
      body = '<p>Only say this when the student really has two plans. Each one is charged every month.</p>' + noteField(ctx, 'What are the two plans for?');
      go = 'Bill both plans';
    } else if (ask.kind === 'run') {
      body = '<p><strong>' + esc(schoolName(ctx, ask.id)) + ': ' + count(ask.count, 'payment') + ', ' + esc(ctx.money(ask.cents)) + '.</strong></p><p class="meta">Real cards are charged as soon as you press the button. This box stays open and shows how far the charges have got.</p>' +
        (ask.progress ? '<p role="status">' + esc(ask.progress) + '</p>' : '') +
        stopButton(ctx);
      go = 'Charge ' + esc(ctx.money(ask.cents));
    } else if (ask.kind === 'finish') {
      body = '<p><strong>' + (ask.count ? count(ask.count, 'change') + ' the next morning.' : 'Nobody is waiting right now.') + '</strong></p><p class="meta">The list is on the page behind this box. After that, each one happens on its own day.</p>';
      go = 'Turn on';
    } else if (ask.kind === 'ninja_card') {
      body = ninjaList(ctx);
      if (ask.look && !ask.look.on) go = 'Turn on';
    } else if (ask.kind === 'lvlup_card') {
      body = ninjaChoices(ctx);
      if (ask.pick) go = 'Use this one';
    } else if (ask.kind === 'pause') {
      body = '<p><strong>' + esc(schoolName(ctx, ask.id)) + '</strong></p><p>No card or bank account is charged there until an owner starts payments again. That covers the register, one-off charges, and monthly tuition. Cash and checks still work.</p>' + ninjaStops(ctx);
      go = 'Pause all payments';
    } else if (ask.kind === 'unpause') {
      body = '<p><strong>' + esc(schoolName(ctx, ask.id)) + '</strong></p><p>The register and one-off charges work again right away.</p><p>' +
        (ask.tuitionOn ? '<strong>Monthly tuition is on here,</strong> so the next morning run charges what is due.' : 'Monthly tuition stays off here.') + '</p>' +
        (carriesNinja(ask.id) ? '<p>Go Ninja payments on cards saved here start again too. One that waited too long is not charged by itself. It is under Needs attention.</p>' : '');
      go = 'Start payments again';
    } else {
      body = startHtml(ctx);
      if (/id="br-total"/.test(body)) go = 'Turn on';
    }
    var title = ask.kind === 'start' && ask.id ? (ask.isOn ? 'New start date for ' : 'Turn on ') + schoolName(ctx, ask.id) : TITLES[ask.kind];
    return '<div class="sheet"><button type="button" class="sheet-back" data-act="br-close" aria-label="Close"' + off + '></button><div class="panel" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h2>' + esc(title) + '</h2>' +
      (row ? '<p class="lede">' + esc([row.memberNames, schoolName(ctx, row.locationId), ask.kind === 'leave_canceled' ? '' : 'due ' + day(row.dueOn)].filter(Boolean).join(' · ')) + '</p>' : '') + body +
      (ask.message ? '<p class="note" role="alert">' + esc(ask.message) + '</p>' : '') +
      '<div class="pipe-actions">' + (go && !ask.done ? '<button type="button" class="big primary" data-act="br-go"' + off + '>' + (busy ? 'Working…' : go) + '</button>' : '') +
      '<button type="button" class="ghost" data-act="br-close"' + off + '>' + (ask.done || !go ? 'Close' : 'Cancel') + '</button></div></div></div>';
  }

  function loadFirst(ctx) {
    var mine = ask;
    mine.first = null;
    var params = new URLSearchParams();
    if (mine.id) {
      params.set('location', mine.id);
      if (mine.startOn) params.set('startOn', mine.startOn);
      if (mine.capCents !== undefined) params.set('dayCapCents', mine.capCents == null ? '' : String(mine.capCents));
    }
    ctx.api('/v1/admin/billing/first-run?' + params.toString()).then(function (res) {
      if (ask !== mine) return;
      if (res && res.ok && res.body) mine.first = res.body;
      else mine.message = messageOf(res, 'The first run could not be worked out.');
      ctx.render();
    });
  }

  /** Reads what a box shows before its button works. */
  function lookUp(ctx, path, take) {
    var mine = ask;
    ctx.api('/v1/admin/billing/goninja-card' + path).then(function (res) {
      if (ask !== mine) return;
      if (res && res.ok && res.body) take(mine, res.body);
      else mine.message = messageOf(res, 'That did not load.');
      ctx.render();
    });
  }
  function countNinja(ctx) {
    var mine = ask;
    ctx.api('/v1/admin/billing/goninja-card').then(function (res) {
      if (ask !== mine) return;
      mine.looked = true;
      if (res && res.ok && res.body) mine.look = res.body;
      ctx.render();
    });
  }
  function loadNinja(ctx) { ask.look = null; lookUp(ctx, '', function (mine, body) { mine.look = body; }); }

  function progressText(run) {
    return (run.chargedCount || 0) + ' paid, ' + (run.declinedCount || 0) + ' declined' +
      (run.leftoverCount ? ', ' + run.leftoverCount + ' still to charge' : '') +
      (run.running || !run.finishedAt ? '. The charges are still going.' : '.');
  }

  function watchRun(ctx, mine, id) {
    if (!mine || !id) return;
    mine.progress = mine.progress || 'The charges have started.';
    ctx.api('/v1/admin/billing/runs/' + encodeURIComponent(id)).then(function (res) {
      if (ask !== mine) return;
      if (res && res.ok && res.body) {
        mine.progress = progressText(res.body);
        if (res.body.running || !res.body.finishedAt) {
          ctx.render();
          setTimeout(function () { watchRun(ctx, mine, id); }, 1000);
          return;
        }
        mine.done = runDone(ctx, res.body);
        mine.progress = '';
        reload();
      } else mine.message = messageOf(res, 'The run could not be read. Look at Past runs.');
      ctx.render();
    });
  }

  function send(ctx, path, method, body, after) {
    var mine = ask;
    busy = true;
    if (mine) mine.message = '';
    ctx.render();
    ctx.api('/v1/admin/billing/' + path, { method: method, body: body }).then(function (res) {
      busy = false;
      after(res || {}, mine);
      ctx.render();
    });
  }

  /** The switches as the server just answered. A load still on its way back is older, so it is dropped. */
  function setConfig(ctx, body) { if (root.CrmOwnerNumbers) root.CrmOwnerNumbers.reload(); cells.config = { key: signedIn(ctx) + '|config', state: 'ready', body: body, message: '' }; }

  function saved(ctx, res, text) {
    setConfig(ctx, res.body);
    finish(ctx, text);
  }

  function finish(ctx, text) {
    ask = null;
    reload();
    ctx.toast('ok', text);
  }

  /** What was sent and not answered may still have gone through. */
  function noAnswer(res) { return !res.ok && (!res.status || res.status >= 500); }

  var LOOK = 'No answer came back. Check this page to see what was saved.';
  /** Nobody knows what was saved, so everything is asked for again before the next press. */
  function lost(mine) { cells = {}; if (mine) mine.done = LOOK; }

  function go(ctx) {
    var kind = ask.kind;
    var bill = ask.target;
    var note = String(typed('br-note', '')).trim();
    var fail = function (text) { ask.message = text; ctx.render(); };
    if (kind === 'run') {
      return send(ctx, 'run', 'POST', { dryRun: false, confirm: true, locationId: ask.id, expectedCount: ask.count, expectedCents: ask.cents }, function (res, mine) {
        reload();
        if (res.ok && res.body && (res.body.running || !res.body.finishedAt && res.body.id && res.status === 202)) watchRun(ctx, mine, res.body.id);
        else if (res.ok) mine.done = runDone(ctx, res.body);
        else if (noAnswer(res)) mine.done = 'No answer came back. Some cards may have been charged. Look at Past runs before you do anything else.';
        else if (codeOf(res) === 'preview_changed') mine.done = messageOf(res, 'The list changed. Nothing was charged.');
        else mine.message = messageOf(res, 'That did not work.');
      });
    }
    if (kind === 'start') {
      if (centsOf(typed('br-total', '')) !== ask.first.totalCents) return fail('Type the total shown above: ' + (ask.first.totalCents / 100).toFixed(2) + '.');
      var change = { confirm: true, expectedCount: ask.first.chargeCount, expectedCents: ask.first.totalCents };
      if (ask.id) {
        var school = { locationId: ask.id, on: true, startOn: ask.startOn };
        if (ask.capCents !== undefined) school.dayCapCents = ask.capCents;
        change.schools = [school];
      } else { change.enabled = true; change.dryRun = false; }
      return send(ctx, 'config', 'PATCH', change, function (res, mine) {
        if (res.ok) return saved(ctx, res, (mine.id ? schoolName(ctx, mine.id) : 'Automatic billing') + (mine.isOn ? ' has a new start date.' : ' is turned on.') + (res.body.chargingOn ? '' : ' Nobody is charged while automatic billing is off.'));
        if (noAnswer(res)) return lost(mine);
        mine.message = messageOf(res, 'That was not saved.');
        if (codeOf(res) === 'preview_changed') loadFirst(ctx);
      });
    }
    if (kind === 'finish') {
      return send(ctx, 'config', 'PATCH', { finishMemberships: true, confirm: true, expectedChanges: ask.count }, function (res, mine) {
        if (res.ok) return saved(ctx, res, 'Turned on. The first run is the next morning.');
        if (noAnswer(res)) return lost(mine);
        mine.message = messageOf(res, 'That was not saved.');
        if (codeOf(res) === 'preview_changed') reload();
      });
    }
    if (kind === 'ninja_card') {
      return send(ctx, 'config', 'PATCH', { goninjaUsesLvlupCard: true, confirm: true, expectedFamilies: ask.look.familyCount, expectedCents: ask.look.totalCents }, function (res, mine) {
        if (res.ok) return saved(ctx, res, 'Turned on. Nothing was charged now.');
        if (noAnswer(res)) return lost(mine);
        mine.message = messageOf(res, 'That was not saved.');
        if (codeOf(res) === 'preview_changed') loadNinja(ctx);
      });
    }
    if (kind === 'lvlup_card') {
      return send(ctx, 'goninja-card/choice', 'POST', { scheduleId: bill.row.scheduleId, profileId: ask.pick }, function (res, mine) {
        if (res.ok) {
          finish(ctx, 'Saved. Nothing was charged.');
          // Chosen from the list of families, so the list comes back.
          if (mine.list) { ask = { kind: 'ninja_card', message: '' }; loadNinja(ctx); }
          return;
        }
        if (noAnswer(res)) return lost(mine);
        mine.message = messageOf(res, 'That was not saved.');
      });
    }
    if (kind === 'pause' || kind === 'unpause') {
      return send(ctx, 'config', 'PATCH', { schools: [{ locationId: ask.id, paused: kind === 'pause' }] }, function (res, mine) {
        if (res.ok) return saved(ctx, res, 'Payments are ' + (kind === 'pause' ? 'paused' : 'on again') + ' at ' + schoolName(ctx, mine.id) + '.');
        if (noAnswer(res)) return lost(mine);
        mine.message = messageOf(res, 'That was not saved.');
      });
    }
    var base = (bill.tried ? 'items/' : 'schedules/') + encodeURIComponent(bill.id);
    var due = bill.tried || bill.pick ? {} : { dueOn: bill.row.dueOn };
    if (kind === 'charge') {
      var offer = bill.row.chargeNow;
      return send(ctx, base + (bill.tried ? '/retry' : '/decide'), 'POST', Object.assign({ action: 'charge_now', confirm: true, expectedCents: offer.totalCents, expectedMethod: offer.methodLabel }, gymdeskSeen(bill.row).length ? { gymdeskSeen: gymdeskSeen(bill.row) } : {}, due), function (res, mine) {
        reload();
        // Payments to fix lists the same bill.
        if (root.CrmFailedDesk) root.CrmFailedDesk.reload();
        if (res.ok) mine.done = res.body.shares ? res.body.shares.map(function (share) { return doneText(ctx, share); }).join('. ') : res.body.message;
        else if (noAnswer(res)) mine.done = 'No answer came back. The card may have been charged. Close this and look at the bill before trying again.';
        else mine.done = messageOf(res, 'Nothing was charged.');
      });
    }
    if (kind === 'place') {
      var payer = Number(typed('br-payer', ''));
      if (!payer) return fail('Pick who paid it.');
      var paid = typed('br-payment', '') || placeable(bill.row)[0].ref;
      busy = true;
      ctx.render();
      ctx.api('/v1/billing/splits/place-payment', { method: 'POST', body: { paymentRef: paid, scheduleId: bill.row.scheduleId, dueOn: bill.row.dueOn, slot: payer } }).then(function (res) {
        busy = false;
        if (res && res.ok && res.body) {
          if (root.CrmSplitUnpaid) root.CrmSplitUnpaid.reload();
          finish(ctx, ctx.money(res.body.usedCents) + ' is on that share.');
        } else if (noAnswer(res || {})) lost(ask);
        else ask.message = messageOf(res, 'That was not saved.');
        ctx.render();
      });
      return;
    }
    var body = Object.assign({ action: kind }, due);
    if (kind === 'gymdesk_paid') {
      body.action = bill.tried ? 'paid_elsewhere' : 'paid';
      body.note = 'GymDesk collected it';
      body.payment = 'gymdesk:' + bill.row.gymdeskShows.rows[0].ref;
      if (bill.row.gymdeskShows.rows.length > 1) {
        body.payment = typed('br-payment', '');
        if (!body.payment) return fail('Pick the payment that went through.');
      }
    }
    if (kind === 'not_tuition' && (bill.row.gymdeskPaid || []).length > 1) {
      body.payment = typed('br-payment', '');
      if (!body.payment) return fail('Pick the payment that was for something else.');
    }
    if (kind === 'tuition_after_all') body.payment = 'gymdesk:' + bill.row.ref;
    if (kind === 'went_through') body.transactionId = String(typed('br-txn', '')).trim();
    if (kind === 'move_to') body.on = String(typed('br-move', ''));
    if (note) body.note = note;
    if ((kind === 'paid' || kind === 'waive' || kind === 'stop_duplicate' || kind === 'keep_both') && !note) return fail('Add a short note first.');
    if (kind === 'paid') {
      if (bill.tried) body.action = 'paid_elsewhere';
      if (bill.row.openPayments.length) {
        var used = typed('br-payment', '');
        if (!used) return fail('Pick the payment, or None of these.');
        body.payment = used === 'none' ? null : used;
      }
    }
    send(ctx, base + (bill.tried ? '/resolve' : '/decide'), 'POST', body, function (res, mine) {
      if (res.ok) finish(ctx, res.body && res.body.status === 'moved' ? 'Moved to ' + day(res.body.nextBillOn) + '.' + (res.body.thenOn ? ' The bill after that is ' + day(res.body.thenOn) + '.' : '') : res.body && res.body.status === 'picked' ? res.body.planName + ' is billed from now on. Nothing was charged.' : res.body && res.body.status === 'not_tuition' ? 'Saved. ' + (res.body.reopened ? 'The bill is open again, under Needs attention.' : 'The tuition is still owed.') + openToo(res.body.others) + ' Nothing was charged. A mistake can be taken back under Needs attention.' : 'Saved.');
      else if (noAnswer(res)) lost(mine);
      else {
        mine.message = messageOf(res, 'That was not saved.');
        // The bill is not what the page showed, so the list behind the box is old.
        if (res.status === 409) reload();
      }
    });
  }

  function readSchool(ctx, id) {
    var row = cells.config.body.schools.filter(function (school) { return school.locationId === id; })[0];
    var startOn = String(typed('br-start-' + id, '')) || null;
    var capText = String(typed('br-cap-' + id, '')).trim();
    var cap = capText ? centsOf(capText) : null;
    if (capText && !cap) { ctx.toast('bad', 'Enter the daily limit in dollars, or leave it empty.'); return null; }
    return { row: row, startOn: startOn, cap: cap, moved: startOn !== row.startOn };
  }

  function openStart(ctx, id) {
    var form = id ? readSchool(ctx, id) : null;
    if (id && !form) return;
    if (id && !form.startOn) { ctx.toast('bad', 'Pick the first day the CRM bills there.'); return; }
    ask = { kind: 'start', id: id, message: '', startOn: form && form.startOn, capCents: form ? form.cap : undefined, isOn: !!(form && form.row.on) };
    loadFirst(ctx);
    ctx.render();
  }

  function saveForm(ctx, change, text) {
    send(ctx, 'config', 'PATCH', change, function (res) {
      if (res.ok) return saved(ctx, res, text);
      if (noAnswer(res)) { lost(); ctx.toast('bad', LOOK); return; }
      ctx.toast('bad', messageOf(res, 'That was not saved.'));
    });
  }

  /** Works while a run is waiting for its answer. The run looks at the switches before each card. */
  function turnOff(ctx, id) {
    if (turningOff) return;
    turningOff = true;
    ctx.render();
    ctx.api('/v1/admin/billing/config', { method: 'PATCH', body: id ? { schools: [{ locationId: id, on: false }] } : { enabled: false } }).then(function (res) {
      turningOff = false;
      var going = ask && ask.kind === 'run' ? ask : null;
      var ok = !!(res && res.ok && res.body);
      var text = ok ? (id ? schoolName(ctx, id) : 'Automatic billing') + ' is turned off. A run that is going stops after the card it is on.'
        : noAnswer(res || {}) ? LOOK : messageOf(res, 'That was not saved.');
      if (ok) { setConfig(ctx, res.body); reload(); } else if (noAnswer(res || {}) && !going) lost();
      if (going && !going.done) { going.message = ok ? text : 'It may still be on. ' + messageOf(res, 'No answer came back. Press it again.'); ctx.render(); }
      else ctx.toast(ok ? 'ok' : 'bad', text);
    });
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'br-') return false;
    var id = el.getAttribute('data-id') || '';
    if (act === 'br-off') { turnOff(ctx, id); return true; }
    if (act === 'br-cards-stop') { if (cards[id]) cards[id].stop = true; ctx.render(); return true; }
    if (busy) return true;
    if (act === 'br-again') { delete cells[el.getAttribute('data-name')]; ctx.render(); return true; }
    if (act === 'br-fold') { opened[id] = !opened[id]; ctx.render(); return true; }
    if (act === 'br-cards' || act === 'br-cards-more') {
      if (cards[id] && cards[id].running) return true;
      if (act === 'br-cards') cards[id] = { rows: [], checked: 0, total: 0, found: 0, noExpiry: 0, after: null, done: false, message: '' };
      checkCards(ctx, id);
      return true;
    }
    if (act === 'br-day') { pickedDay = String(typed('br-day', '')); delete cells.preview; ctx.render(); return true; }
    if (act === 'br-close') { ask = null; ctx.render(); return true; }
    if (act === 'br-go') { if (ask && !ask.done) go(ctx); return true; }
    if (act === 'br-ask') {
      var kind = el.getAttribute('data-kind');
      if (kind === 'start') { openStart(ctx, id); return true; }
      if (kind === 'pause' || kind === 'unpause') {
        var school = cells.config.body.schools.filter(function (row) { return row.locationId === id; })[0];
        ask = { kind: kind, id: id, message: '', tuitionOn: school.on && !!school.startOn && cells.config.body.chargingOn };
        if (kind === 'pause' && carriesNinja(id)) countNinja(ctx);
      } else if (kind === 'ninja_card') {
        ask = { kind: kind, message: '' };
        loadNinja(ctx);
      } else if (kind === 'finish') {
        ask = { kind: kind, message: '', count: cells.changes.body.changes.length };
      } else if (kind === 'run') {
        var totals = cells.preview.body.totals;
        ask = { kind: kind, id: oneSchool(ctx), message: '', count: totals.readyCount, cents: totals.readyCents };
      } else {
        var listed = el.getAttribute('data-list') === '1' && ask && ask.look ? ask.look.families.filter(function (row) { return row.scheduleId === id; })[0] : null;
        var found = listed ? { row: { scheduleId: id, memberNames: listed.memberNames, locationId: listed.locationId, dueOn: listed.firstOn } } : kind === 'tuition_after_all' ? findOther(id) : kind === 'not_tuition' ? findPaid(id, el.getAttribute('data-due')) : el.getAttribute('data-pick') === '1' ? findPlan(id) : findBill(id, el.getAttribute('data-tried') === '1', el.getAttribute('data-due'));
        if (!found) return true;
        ask = { kind: kind, target: found, message: '', list: !!listed };
        if (kind === 'lvlup_card') lookUp(ctx, '/choice?scheduleId=' + encodeURIComponent(found.row.scheduleId), function (mine, body) { mine.methods = body.methods; mine.pick = body.chosenId || ''; });
      }
      ctx.render();
      return true;
    }
    if (act === 'br-lvlup') { if (ask) ask.pick = id; ctx.render(); return true; }
    if (act === 'br-ninja-off') { saveForm(ctx, { goninjaUsesLvlupCard: false }, 'Turned off. Go Ninja only uses cards saved at Go Ninja.'); return true; }
    if (act === 'br-finish-off') { saveForm(ctx, { finishMemberships: false }, 'Turned off.'); return true; }
    if (act === 'br-save-main') {
      var days = String(typed('br-retry', '')).split(/[\s,]+/).filter(Boolean).map(Number);
      var late = String(typed('br-late', '')).trim();
      saveForm(ctx, { retryDays: days, maxDaysLate: late === '' ? -1 : Number(late) }, 'Saved.');
      return true;
    }
    if (act === 'br-save-school') {
      var form = readSchool(ctx, id);
      if (!form) return true;
      if (form.row.on && form.moved && form.startOn) { openStart(ctx, id); return true; }
      saveForm(ctx, { schools: [{ locationId: id, startOn: form.startOn, dayCapCents: form.cap }] }, 'Saved.');
      return true;
    }
    return true;
  }

  function reloadAll() { cells = {}; if (root.CrmOwnerNumbers) root.CrmOwnerNumbers.reload(); }

  /**
   * "Charge this bill now?" for a failed bill another page lists. `row` is the bill as that page got it,
   * with the chargeNow the server offered. The same sheet and the same request as on this page.
   */
  function askCharge(ctx, row) {
    if (busy || !row || !row.chargeNow || !row.chargeNow.totalCents) return;
    ask = { kind: 'charge', target: { id: row.id, tried: true, row: row }, message: '' };
    ctx.render();
  }

  root.CrmBillingRun = { page: page, dialog: dialog, handle: handle, askCharge: askCharge, /** Ask for everything again, for somebody who comes back to the page. */ reload: reloadAll };
})(typeof globalThis !== 'undefined' ? globalThis : window);
