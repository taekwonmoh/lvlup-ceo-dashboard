/**
 * Two lead pages of the staff CRM: every first class that is coming up, and leads that may be the
 * same person. Both only read, except Merge, which the server allows only when its switch is on
 * and only for a school lead, a manager or an owner. See HOOKS.md, "window.CrmLeadLists".
 */
(function (root) {
  'use strict';

  var VIEWS = { 'first-classes': '/v1/leads/first-classes', 'lead-duplicates': '/v1/leads/duplicates' };
  var st = { key: '', state: '', data: null, error: '', keep: {}, ask: '', busy: false, said: {} };

  function owns(view) { return !!VIEWS[view]; }

  function queryOf(ctx) {
    var parts = (ctx.query || []).slice();
    if (ctx.school && ctx.school !== 'all') parts.push('locationId=' + encodeURIComponent(ctx.school));
    return parts.length ? '?' + parts.join('&') : '';
  }

  function load(view, ctx, quiet) {
    var key = view + '|' + queryOf(ctx);
    st.key = key;
    if (!quiet) { st.state = 'loading'; st.data = null; st.error = ''; st.keep = {}; st.ask = ''; st.said = {}; }
    ctx.api(VIEWS[view] + queryOf(ctx)).then(function (res) {
      if (st.key !== key) return; // another page or school was asked for since
      if (res.ok && res.body) { st.state = 'ready'; st.data = res.body; st.error = ''; }
      else {
        st.state = 'error';
        st.error = res.status === 403 ? 'Your login cannot open this list.' : 'This list did not load. Check the connection and try again.';
      }
      ctx.render();
    });
  }

  function where(ctx) {
    if (ctx.school && ctx.school !== 'all') return ctx.schoolName(ctx.school);
    return ctx.side === 'goninja' ? 'both Go Ninja locations' : 'every school you can open';
  }

  function dayWords(day, today) {
    var date = new Date(day + 'T12:00:00Z');
    var words = date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
    if (day === today) return 'Today, ' + words;
    var next = new Date(today + 'T12:00:00Z');
    next.setUTCDate(next.getUTCDate() + 1);
    return day === next.toISOString().slice(0, 10) ? 'Tomorrow, ' + words : words;
  }

  function back(ctx) {
    return '<div class="chips ll-back"><a class="chip" href="#leads">Leads</a><a class="chip" href="#trials">Trials</a>' +
      (ctx.side === 'goninja' ? '' : '<a class="chip' + (ctx.view === 'first-classes' ? ' on' : '') + '" href="#first-classes">First classes coming up</a>') +
      (ctx.seesContact ? '<a class="chip' + (ctx.view === 'lead-duplicates' ? ' on' : '') + '" href="#lead-duplicates">Possible duplicates</a>' : '') + '</div>';
  }

  function waiting(ctx) {
    if (st.state === 'error') return '<section class="card"><p class="quiet">' + ctx.esc(st.error) + '</p><button type="button" class="big" data-act="ll-again">Try again</button></section>';
    return '<p class="quiet">Loading…</p>';
  }

  function openButton(ctx, row) {
    return '<button type="button" class="pipe-name" data-act="ll-open" data-id="' + ctx.esc(row.leadId || row.id) + '" data-name="' + ctx.esc(row.name) + '" data-parent="' + ctx.esc(row.parent || '') +
      '" data-school="' + ctx.esc(row.locationId) + '"><strong>' + ctx.esc(row.name) + '</strong></button>';
  }

  function firstClasses(ctx) {
    var esc = ctx.esc;
    var head = '<h1>First classes coming up</h1><p class="lede">Every first class from today on, at ' + esc(where(ctx)) + '. The soonest is first.</p>' + back(ctx);
    if (st.state !== 'ready' || !st.data) return head + waiting(ctx);
    var rows = st.data.rows || [];
    if (!rows.length) return head + '<section class="card"><p class="quiet">No first class is booked from today on.</p></section>';
    var days = [];
    rows.forEach(function (row) {
      var last = days[days.length - 1];
      if (!last || last.day !== row.day) { last = { day: row.day, rows: [] }; days.push(last); }
      last.rows.push(row);
    });
    var several = (st.data.schools || []).length > 1;
    return head + '<p class="meta">' + rows.length + (rows.length === 1 ? ' first class' : ' first classes') + ' booked. ' + (st.data.thisWeek || 0) + ' in the next 7 days.</p>' +
      days.map(function (group) {
        return '<section class="card ll-day"><h2>' + esc(dayWords(group.day, st.data.today || ctx.today)) + '</h2><ul class="ll-rows">' + group.rows.map(function (row) {
          var bits = [row.age != null ? 'Age ' + row.age : '', row.parent ? 'Parent ' + row.parent : '', row.className, several ? row.school : ''].filter(Boolean).join(' · ');
          return '<li class="ll-row"><span class="ll-time">' + esc(row.time) + '</span><span class="ll-who">' + openButton(ctx, row) +
            (row.waitlist ? ' <span class="badge">Waitlist</span>' : '') + (row.confirmed ? ' <span class="badge">Confirmed</span>' : '') +
            '<span class="meta">' + esc(bits) + '</span></span></li>';
        }).join('') + '</ul></section>';
      }).join('');
  }

  function keptOf(group) { return st.keep[group.key] || group.leads[0].id; }

  function duplicates(ctx) {
    var esc = ctx.esc;
    var head = '<h1>Possible duplicates</h1><p class="lede">Leads that share an email, a phone, or a student and a parent, at ' + esc(where(ctx)) +
      '. This page changes nothing until somebody merges.</p>' + back(ctx);
    if (st.state !== 'ready' || !st.data) return head + waiting(ctx);
    var groups = st.data.groups || [];
    if (!groups.length) return head + '<section class="card"><p class="quiet">No possible duplicates right now.</p></section>';
    var canMerge = st.data.canMerge === true;
    return head + '<p class="meta">' + (st.data.total || groups.length) + (Number(st.data.total || groups.length) === 1 ? ' group' : ' groups') + ' to look at.' +
      (st.data.more ? ' The first ' + groups.length + ' are listed.' : '') + (canMerge ? '' : ' Merging is turned off, so this list is only for looking.') + '</p>' +
      groups.map(function (group) {
        var kept = keptOf(group);
        var keptRow = group.leads.filter(function (row) { return row.id === kept; })[0] || group.leads[0];
        var rows = group.leads.map(function (row) {
          var facts = [row.parent ? 'Parent ' + row.parent : '', row.school, row.stageLabel, row.sourceLabel, 'Added ' + row.created,
            row.notes ? row.notes + (row.notes === 1 ? ' note' : ' notes') : '', row.classes ? row.classes + (row.classes === 1 ? ' first class' : ' first classes') : ''].filter(Boolean).join(' · ');
          var contact = [row.email, row.phone].filter(Boolean).join(' · ');
          var pick = canMerge ? '<button type="button" class="chip ll-keep' + (row.id === kept ? ' on' : '') + '" data-act="ll-keep" data-group="' + esc(group.key) + '" data-id="' + esc(row.id) +
            '" aria-pressed="' + (row.id === kept ? 'true' : 'false') + '">' + (row.id === kept ? 'Keeping this one' : 'Keep this one') + '</button>' : '';
          return '<li class="ll-row"><span class="ll-who">' + openButton(ctx, row) + '<span class="meta">' + esc(facts) + '</span>' + (contact ? '<span class="meta">' + esc(contact) + '</span>' : '') + '</span>' + pick + '</li>';
        }).join('');
        var asking = st.ask === group.key;
        var others = group.leads.length - 1;
        var foot = '';
        if (canMerge && asking) {
          foot = '<div class="ll-ask" role="group" aria-label="Merge these leads"><p>Merge ' + others + (others === 1 ? ' lead' : ' leads') + ' into ' + esc(keptRow.name) + ' at ' + esc(keptRow.school) +
            '? Their notes, first classes and sign-ups move to that lead. Nothing is deleted.</p>' +
            '<button type="button" class="big primary" data-act="ll-merge-yes" data-group="' + esc(group.key) + '"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Merging…' : 'Merge') + '</button>' +
            '<button type="button" class="big" data-act="ll-merge-no"' + (st.busy ? ' disabled' : '') + '>Not now</button></div>';
        } else if (canMerge) {
          foot = '<button type="button" class="big" data-act="ll-merge-ask" data-group="' + esc(group.key) + '">Merge into the one you keep</button>';
        }
        return '<section class="card ll-group"><p class="ll-why">' + group.why.map(function (why) { return '<span class="badge origin">' + esc(why) + '</span>'; }).join(' ') + '</p>' +
          (group.otherNames ? '<p class="meta">The student names are not the same. These may be brothers and sisters, so look before you merge.</p>' : '') +
          '<ul class="ll-rows">' + rows + '</ul>' + (st.said[group.key] ? '<p class="ll-said" role="alert">' + esc(st.said[group.key]) + '</p>' : '') + foot + '</section>';
      }).join('');
  }

  /** The page for `ctx.view`. Asks the server when the page, the school or the side changed. */
  function page(ctx) {
    if (!owns(ctx.view)) return '';
    if (st.key !== ctx.view + '|' + queryOf(ctx)) load(ctx.view, ctx);
    return '<div class="lead-lists">' + (ctx.view === 'first-classes' ? firstClasses(ctx) : duplicates(ctx)) + '</div>';
  }

  function groupOf(key) { return ((st.data && st.data.groups) || []).filter(function (group) { return group.key === key; })[0] || null; }

  function handle(act, el, ctx) {
    if (!act || act.indexOf('ll-') !== 0) return false;
    if (act === 'll-open') {
      ctx.openLead(el.getAttribute('data-id'), { name: el.getAttribute('data-name') || '', parent: el.getAttribute('data-parent') || '', locationId: el.getAttribute('data-school') || '' });
      return true;
    }
    if (act === 'll-again') { load(ctx.view, ctx); ctx.render(); return true; }
    if (act === 'll-keep') { st.keep[el.getAttribute('data-group')] = el.getAttribute('data-id'); ctx.render(); return true; }
    if (act === 'll-merge-ask') { st.ask = el.getAttribute('data-group') || ''; ctx.render(); return true; }
    if (act === 'll-merge-no') { st.ask = ''; ctx.render(); return true; }
    if (act === 'll-merge-yes') {
      var group = groupOf(el.getAttribute('data-group'));
      if (!group || st.busy) return true;
      var keepId = keptOf(group);
      st.busy = true;
      ctx.render();
      ctx.api('/v1/leads/merge' + ((ctx.query || []).length ? '?' + ctx.query.join('&') : ''), {
        method: 'POST',
        body: { keepId: keepId, mergeIds: group.leads.map(function (row) { return row.id; }).filter(function (id) { return id !== keepId; }) },
      }).then(function (res) {
        st.busy = false;
        st.ask = '';
        if (res.ok) {
          ctx.toast('ok', 'Merged. Nothing was deleted.');
          load(ctx.view, ctx, true);
        } else {
          st.said[group.key] = (res.body && res.body.error && res.body.error.message) || 'The merge did not go through. Nothing was changed.';
        }
        ctx.render();
      });
      return true;
    }
    return true;
  }

  /** Forgets what was loaded, so the page asks again the next time it is drawn. */
  function forget() { st.key = ''; st.state = ''; st.data = null; }

  root.CrmLeadLists = { owns: owns, page: page, handle: handle, forget: forget };
})(typeof window !== 'undefined' ? window : globalThis);
