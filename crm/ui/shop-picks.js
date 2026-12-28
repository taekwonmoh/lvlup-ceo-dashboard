/*
 * Pro Shop suggestions by belt: the rows a family sees, and the list staff keep.
 * The server picks the items (crm/src/shop-picks.ts). This only shows them.
 */
(function (root) {
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function money(cents) { return ('$' + (Number(cents || 0) / 100).toFixed(2)).replace('.00', ''); }

  function itemHtml(kid, item) {
    var attrs = item.kind === 'custom'
      ? ' data-act="custom-open" data-id="' + esc(item.product) + '" data-child="' + esc(kid.id) + '" data-style="' + esc(item.style || '') + '"'
      : ' data-act="product-open" data-sku="' + esc(item.sku) + '"';
    return '<button type="button" class="sp-item"' + attrs + (item.size ? ' data-size="' + esc(item.size) + '"' : '') + '>' +
      (item.photoUrl ? '<img src="' + esc(item.photoUrl) + '" alt="" loading="lazy">' : '') +
      '<span><strong>' + esc(item.name) + '</strong><small>' + esc(item.why) + (item.size ? ' Last size: ' + esc(item.size) + '.' : '') + '</small></span><b>' + (item.kind === 'custom' && item.product === 'uniform' ? 'From ' : '') + money(item.priceCents) + '</b></button>';
  }

  /** One row for each student. On the home page, the first two and a way to the rest. */
  function family(children, where) {
    if (!children || !children.length) return '';
    var most = where === 'home' ? 2 : 4;
    return '<section class="sp ' + where + '" aria-label="Suggestions for your family">' + children.map(function (kid) {
      return '<div class="sp-kid"><h2>For ' + esc(kid.firstName) + (kid.belt ? ', ' + esc(kid.belt) : '') + '</h2><div class="sp-items">' + kid.items.slice(0, most).map(function (item) { return itemHtml(kid, item); }).join('') + '</div></div>';
    }).join('') + (where === 'home' ? '<button type="button" class="textbtn" data-act="tab" data-tab="shop">See more in the Pro Shop</button>' : '') + '</section>';
  }

  /** Staff: what is suggested, for which belts, and what each line shows today. Returns the node. */
  function desk(ctx) {
    var node = document.createElement('div');
    node.className = 'sp-desk';
    var data = ctx.data;
    var form = null;
    var busy = false;

    function program(code) { return data.programs.filter(function (row) { return row.code === code; })[0] || data.programs[0]; }
    function rankName(code, id) { return (program(code).ranks.filter(function (row) { return row.id === id; })[0] || { name: id }).name; }
    function itemName(item) { return item === 'custom:uniform' ? 'Custom uniform' : item === 'custom:belt' ? 'Custom belt' : item; }
    function when(pick) {
      var team = data.teams.filter(function (row) { return row.code === pick.team; })[0];
      return [pick.rankFrom === pick.rankTo ? rankName(pick.program, pick.rankFrom) : rankName(pick.program, pick.rankFrom) + ' to ' + rankName(pick.program, pick.rankTo),
        pick.cycles.length ? 'Cycle ' + pick.cycles.join(', ') : 'All year', team ? team.name + ' only' : '',
        pick.minAge || pick.maxAge ? 'Ages ' + (pick.minAge || 'any') + ' to ' + (pick.maxAge || 'any') : ''].filter(Boolean).join(' · ');
    }
    function options(rows, picked) { return rows.map(function (row) { return '<option value="' + esc(row[0]) + '"' + (String(row[0]) === String(picked == null ? '' : picked) ? ' selected' : '') + '>' + esc(row[1]) + '</option>'; }).join(''); }

    function formHtml() {
      var ranks = program(form.program).ranks.map(function (row) { return [row.id, row.name]; });
      var custom = form.item.indexOf('custom:') === 0;
      return '<div class="sp-form"><h4>' + (form.id ? 'Change this line' : 'New line') + '</h4><div class="sp-grid">' +
        '<label>Program<select data-f="program">' + options(data.programs.map(function (row) { return [row.code, row.name]; }), form.program) + '</select></label>' +
        '<label>First belt<select data-f="rankFrom">' + options(ranks, form.rankFrom) + '</select></label>' +
        '<label>Last belt<select data-f="rankTo">' + options(ranks, form.rankTo) + '</select></label>' +
        '<label>What<select data-f="what">' + options([['shop', 'A shop item'], ['custom:uniform', 'Custom uniform'], ['custom:belt', 'Custom belt']], custom ? form.item : 'shop') + '</select></label>' +
        (custom ? '' : '<label class="sp-name">Item name<input data-f="item" list="sp-items" maxlength="60" autocomplete="off" value="' + esc(form.item) + '"><small>Pick a name from the list to suggest that exact item.</small></label><datalist id="sp-items">' + data.items.map(function (name) { return '<option value="' + esc(name) + '"></option>'; }).join('') + '</datalist>') +
        '<label>Team<select data-f="team">' + options([['', 'Everyone']].concat(data.teams.map(function (row) { return [row.code, row.name + ' only']; })), form.team) + '</select></label>' +
        '<label>Youngest age<input data-f="minAge" inputmode="numeric" maxlength="2" placeholder="Any" value="' + esc(form.minAge) + '"></label>' +
        '<label>Oldest age<input data-f="maxAge" inputmode="numeric" maxlength="2" placeholder="Any" value="' + esc(form.maxAge) + '"></label></div>' +
        '<fieldset><legend>Testing cycles</legend><p class="meta">Leave all of them off for all year. This is cycle ' + esc(data.cycle) + '.</p><div class="sp-cycles">' + [1, 2, 3, 4, 5, 6].map(function (n) {
          return '<label><input type="checkbox" data-cycle="' + n + '"' + (form.cycles.indexOf(n) >= 0 ? ' checked' : '') + '> ' + n + '</label>';
        }).join('') + '</div></fieldset>' +
        '<label>Why, in one line. Families read this.<input data-f="why" maxlength="120" value="' + esc(form.why) + '"></label>' +
        '<label class="sp-check"><input type="checkbox" data-f="active"' + (form.active ? ' checked' : '') + '> Show this</label>' +
        '<div class="event-actions"><button type="button" class="big primary" data-sp="save"' + (busy ? ' disabled' : '') + '>Save</button><button type="button" class="big" data-sp="cancel">Cancel</button></div></div>';
    }
    function draw() {
      node.innerHTML = '<p class="meta">A family sees these in the Pro Shop and on their home page when the belt fits. An item they already bought, and one that is out of stock, is not shown.</p>' +
        (form ? formHtml() : '<button type="button" class="big" data-sp="new">Add a line</button>') +
        data.picks.map(function (pick) {
          return '<div class="sp-line' + (pick.active ? '' : ' off') + '"><span><strong>' + esc(itemName(pick.item)) + '</strong><small>' + esc(program(pick.program).name + ': ' + when(pick)) + '</small><small>' + esc(pick.why) + '</small></span>' +
            '<span class="sp-shows' + (pick.active && !pick.shows ? ' none' : '') + '">' + (!pick.active ? 'Off' : pick.shows ? 'Shows ' + esc(pick.shows) : pick.note ? esc(pick.note) : pick.item.indexOf('custom:') === 0 ? 'Custom orders are off' : 'Not in the shop, or out of stock') + '</span>' +
            '<button type="button" class="big" data-sp="edit" data-id="' + esc(pick.id) + '">Change</button></div>';
        }).join('');
    }
    function take() {
      Array.prototype.forEach.call(node.querySelectorAll('[data-f]'), function (box) {
        var name = box.getAttribute('data-f');
        if (name === 'what') { if (box.value !== 'shop') form.item = box.value; else if (form.item.indexOf('custom:') === 0) form.item = ''; }
        else if (name !== 'item' || node.querySelector('[data-f="what"]').value === 'shop') form[name] = box.type === 'checkbox' ? box.checked : box.value;
      });
      form.cycles = Array.prototype.filter.call(node.querySelectorAll('[data-cycle]'), function (box) { return box.checked; }).map(function (box) { return Number(box.getAttribute('data-cycle')); });
    }
    node.addEventListener('change', function (evt) {
      var name = evt.target.getAttribute('data-f');
      if (name !== 'program' && name !== 'what') return;
      take();
      if (name === 'program') { var ranks = program(form.program).ranks; form.rankFrom = ranks[0].id; form.rankTo = ranks[ranks.length - 1].id; }
      draw();
    });
    node.addEventListener('click', function (evt) {
      var button = evt.target.closest && evt.target.closest('[data-sp]');
      if (!button || busy) return;
      evt.stopPropagation();
      var act = button.getAttribute('data-sp');
      if (act === 'new') { var first = data.programs[0]; form = { id: '', program: first.code, rankFrom: first.ranks[0].id, rankTo: first.ranks[first.ranks.length - 1].id, item: '', cycles: [], team: '', minAge: '', maxAge: '', why: '', active: true }; }
      if (act === 'edit') { form = Object.assign({}, data.picks.filter(function (row) { return row.id === button.getAttribute('data-id'); })[0]); }
      if (act === 'cancel') form = null;
      if (act !== 'save') { draw(); if (form && node.querySelector('.sp-form').scrollIntoView) node.querySelector('.sp-form').scrollIntoView({ block: 'center' }); return; }
      take();
      busy = true;
      button.disabled = true;
      ctx.send('/v1/pro-shop/picks', { method: 'POST', body: form }).then(function (res) {
        busy = false;
        button.disabled = false;
        if (!res || !res.ok || !res.body || !res.body.saved) { ctx.toast('bad', (res && res.body && res.body.error && res.body.error.message) || 'Not saved. Check the connection and try again.'); return; }
        data = res.body;
        form = null;
        draw();
        ctx.toast('ok', 'Saved.');
      });
    });
    draw();
    return node;
  }

  root.CrmShopPicks = { family: family, desk: desk };
})(typeof globalThis !== 'undefined' ? globalThis : this);
