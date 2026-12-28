/* Families who wrote on goninja.net or lvlupma.com: who to call on Today, what they asked on the Leads page, and
 * where the sales came from on the Ads page and on the Leads page of the Go Ninja side. Until the owner turns a switch on, the server has nothing and
 * nothing here is drawn. A phone number is plain text: a link would call or text from the person's own phone. */
(function (root) {
  var FRESH = 60000;
  var FEW = 5;
  var calls = null;   // { key, at, busy, rows, error }
  var table = null;   // the same for the sources, with the days
  var days = 90;
  var all = false;
  var on = false;     // the server said that a switch is on, or a family was on the list. Before that no error is shown: nobody may be using this
  var shown = false;  // the table was on this page once, so its switch is on
  var done = {};      // request id -> { is: 'busy' | 'called' | 'open', words, at }: what was pressed here

  function phone(raw) {
    var d = String(raw || '').replace(/\D/g, '').slice(-10);
    return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(raw || '');
  }
  function day(date, how) { return new Date(date).toLocaleDateString('en-US', Object.assign({ timeZone: 'America/Chicago' }, how || { month: 'short', day: 'numeric' })); }
  function stamp(iso) { return day(iso) + ', ' + new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' '); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function button(act, label, attrs, cls, off) { return '<button type="button" class="' + (cls || 'big') + '" data-act="' + act + '"' + (attrs || '') + (off ? ' disabled' : '') + '>' + label + '</button>'; }

  /** Reads once a minute at the most, and leaves the old answer on the page while it reads again. */
  function read(ctx, had, key, path, keep) {
    if (had && had.key === key && (had.busy || Date.now() - had.at < FRESH)) return had;
    var row = { key: key, at: Date.now(), busy: true, body: had && had.key === key ? had.body : null, error: false };
    ctx.api(path).then(function (res) {
      row.busy = false;
      var was = JSON.stringify([row.body, row.error]);
      if (res && res.ok && res.body) {
        row.body = res.body;
        row.error = false;
        if (res.body.calls && (res.body.on || res.body.calls.length)) on = true;
        // The server knows better than a press from before this was asked.
        (res.body.calls || []).forEach(function (one) { if (done[one.id] && done[one.id].is !== 'busy' && done[one.id].at < row.at) delete done[one.id]; });
      }
      else {
        // A login that may not see this, or a CRM from before it: nothing to show. No answer is said in words.
        row.error = !res || !res.status || res.status >= 500;
        if (!row.error) row.body = null;
      }
      if (keep() === row && JSON.stringify([row.body, row.error]) !== was) ctx.render();
    });
    return row;
  }
  /** What to ask for: one location or all, and the side of the switch when one is chosen. */
  function where(ctx) { return ['locationId=' + encodeURIComponent(ctx.scope && ctx.scope !== 'all' ? ctx.scope : 'all')].concat(ctx.query || []).join('&'); }
  function load(ctx) {
    if (ctx.off) return null;
    calls = read(ctx, calls, where(ctx), '/v1/web-requests?' + where(ctx), function () { return calls; });
    return calls;
  }

  /* ---- one request ---- */

  function facts(ctx, row) {
    return [row.childAge ? 'Child is ' + row.childAge : '', row.groupSize ? plural(row.groupSize, 'person', 'people') : '', row.groupOn ? 'for ' + day(row.groupOn + 'T18:00:00Z', { weekday: 'short', month: 'short', day: 'numeric' }) : ''].filter(Boolean).map(ctx.esc).join(' · ');
  }
  function said(ctx, row) { return row.message ? '<p class="wr-said">“' + ctx.esc(row.message) + '”</p>' : ''; }
  function texts(row) { return row.phone ? row.texts ? 'Texts are OK' : 'Do not text: they did not say yes to it' : ''; }
  function doneHtml(ctx, row) {
    var id = ' data-id="' + ctx.esc(row.id) + '"', name = '<span class="sr-only"> ' + ctx.esc(row.name) + '</span>', mine = done[row.id] || { is: row.called ? 'called' : 'open' }, word = row.phone ? 'Called' : 'Answered';
    if (mine.is === 'called') return '<div class="fc-acts"><span class="ci-in" role="status">' + word + '</span>' + button('wr-undo', 'Undo' + name, id, 'textbtn') + '</div>';
    return (mine.words ? '<p class="info-error" role="alert">' + ctx.esc(mine.words) + '</p>' : '') + '<div class="fc-acts">' + button('wr-called', (mine.is === 'busy' ? 'Saving' : word) + name, id, 'big primary', mine.is === 'busy') + '</div>';
  }
  function callHtml(ctx, row) {
    var esc = ctx.esc;
    return '<li class="fc-task wr-ask"><strong>' + (row.phone ? 'Call ' + esc(row.name) + ': <span class="wr-phone">' + esc(phone(row.phone)) + '</span>' : 'Write to ' + esc(row.name) + ': ' + esc(row.email)) + '</strong>' +
      '<span class="meta">' + [!ctx.scope || ctx.scope === 'all' ? ctx.school(row.locationId).name : '', row.what, row.about].filter(Boolean).map(esc).join(' · ') + '</span>' + (facts(ctx, row) ? '<span class="meta">' + facts(ctx, row) + '</span>' : '') + said(ctx, row) +
      '<span class="meta">' + [row.phone ? row.email : '', texts(row), stamp(row.at)].filter(Boolean).map(esc).join(' · ') + '</span>' + doneHtml(ctx, row) + '</li>';
  }

  /** The list for Today, or ''. `wrap` puts it in a card of that page. */
  function todayHtml(ctx, wrap) {
    var row = load(ctx);
    if (!row) return '';
    var rows = ((row.body && row.body.calls) || []).filter(function (one) { return !ctx.inView || ctx.inView(one.locationId); });
    var html = row.error && on ? '<div class="note" role="alert"><p>The families who wrote on the website did not load.</p>' + button('wr-retry', 'Try again') + '</div>' : '';
    if (rows.length) {
      html += '<ul class="fc-list fc-tasks" aria-label="Families who wrote on the website">' + (all ? rows : rows.slice(0, FEW)).map(function (one) { return callHtml(ctx, one); }).join('') + '</ul>' +
        (rows.length > FEW ? button('wr-all', all ? 'Show fewer' : 'Show all ' + rows.length, '', 'textbtn') : '');
    }
    return html && wrap ? wrap(html) : html;
  }

  /** What this family asked, on the card of a lead. */
  function leadHtml(ctx, lead) {
    var asks = (lead && lead.asks) || [];
    if (!asks.length) return '';
    return '<div class="wr-asks">' + asks.map(function (row) {
      var esc = ctx.esc;
      return '<div class="wr-ask"><span class="meta">' + esc(row.what + ', ' + stamp(row.at)) + '</span>' + (row.about ? '<strong>' + esc(row.about) + '</strong>' : '') + (facts(ctx, row) ? '<span class="meta">' + facts(ctx, row) + '</span>' : '') + said(ctx, row) +
        '<span class="meta">' + [phone(row.phone), row.email, texts(row)].filter(Boolean).map(esc).join(' · ') + '</span>' + (row.needsCall ? doneHtml(ctx, row) : '') + '</div>';
    }).join('') + '</div>';
  }

  /* ---- where the sales came from ---- */

  function sourcesHtml(ctx) {
    if (ctx.off || ctx.ninja === false) return '';
    table = read(ctx, table, where(ctx) + '|' + days, '/v1/web-requests/sources?' + where(ctx) + '&days=' + days, function () { return table; });
    if (table.error) return !shown ? '' : '<section class="card"><h2>Where Go Ninja sales came from</h2><p role="alert">This table did not load.</p>' + button('wr-retry', 'Try again') + '</section>';
    // A new number of days is on its way: the switch is known to be on, so the card stays.
    var body = table.body;
    if (body ? !body.on : !shown) return '';
    shown = true;
    var money = !!body && body.rows.some(function (row) { return row.moneyCents != null; });
    return '<section class="card wr-sources"><h2>Where Go Ninja sales came from</h2><p class="meta">Questions, parties and camps from goninja.net. A sale belongs to the ad or link the family came from when they paid.</p>' +
      '<div class="chips" role="group" aria-label="How far back">' + [[30, '30 days'], [90, '90 days'], [365, '12 months']].map(function (one) {
        return '<button type="button" class="chip' + (one[0] === days ? ' on' : '') + '" data-act="wr-days" data-days="' + one[0] + '" aria-pressed="' + (one[0] === days) + '">' + one[1] + '</button>';
      }).join('') + '</div>' +
      (!body ? '<p class="quiet" role="status">Loading…</p>' : !body.rows.length ? '<p class="quiet">Nothing in this time.</p>'
        : '<div class="funnel-table-wrap"><table class="funnel-table"><thead><tr><th>Where from</th><th>Questions</th><th>Parties</th><th>Camps</th>' + (money ? '<th>Money</th>' : '') + '</tr></thead><tbody>' +
          body.rows.map(function (row) { return '<tr><td>' + ctx.esc(row.label) + '</td><td>' + Number(row.requests) + '</td><td>' + Number(row.parties) + '</td><td>' + Number(row.camps) + '</td>' + (money ? '<td>' + ctx.esc(ctx.money(row.moneyCents)) + '</td>' : '') + '</tr>'; }).join('') + '</tbody></table></div>' +
          (money ? '<p class="meta">What was paid, with card fees, less what went back.</p>' : '')) + '</section>';
  }

  /* ---- presses ---- */

  function save(ctx, id, called) {
    var had = done[id];
    if (had && had.is === 'busy') return;
    done[id] = { is: 'busy', at: Date.now() };
    ctx.render();
    ctx.api('/v1/web-requests/' + encodeURIComponent(id) + '/' + (called ? 'called' : 'not-called'), { method: 'POST', body: {} }).then(function (res) {
      if (res && res.ok) done[id] = { is: called ? 'called' : 'open', at: Date.now() };
      else {
        done[id] = { is: 'open', at: Date.now(), words: !res || !res.status || res.status >= 500 ? 'The CRM did not answer. We do not know if this was saved. Press the button again.' : (res.body && res.body.error && res.body.error.message) || 'This was not saved.' };
        if (!called && res && res.status && res.status < 500) done[id].is = 'called';
      }
      ctx.render();
      // The button that was pressed is gone. The keyboard goes to the one in its place.
      var doc = root.document;
      if (!doc || !doc.querySelector || (doc.activeElement && doc.activeElement !== doc.body)) return;
      var next = doc.querySelector('[data-act="' + (done[id].is === 'called' ? 'wr-undo' : 'wr-called') + '"][data-id="' + id + '"]');
      if (next) next.focus({ preventScroll: true });
    });
  }

  function handle(act, el, ctx) {
    if (String(act || '').indexOf('wr-') !== 0) return false;
    if (act === 'wr-called') save(ctx, el.getAttribute('data-id'), true);
    if (act === 'wr-undo') save(ctx, el.getAttribute('data-id'), false);
    if (act === 'wr-all') { all = !all; ctx.render(); }
    if (act === 'wr-days') { days = Number(el.getAttribute('data-days')) || 90; ctx.render(); }
    if (act === 'wr-retry') { calls = null; table = null; ctx.render(); }
    return true;
  }

  /** Every minute while Today is open. A row that was called stays until then, with Undo. */
  function poll(ctx) {
    var el = root.document && root.document.activeElement;
    if (!calls || calls.busy || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    load(ctx);
  }
  /** Another person on a shared iPad, or another side. */
  function reset() { calls = table = null; done = {}; all = on = shown = false; days = 90; }

  root.CrmWebAsks = { todayHtml: todayHtml, leadHtml: leadHtml, sourcesHtml: sourcesHtml, handle: handle, poll: poll, reset: reset, phone: phone };
})(typeof window !== 'undefined' ? window : globalThis);
