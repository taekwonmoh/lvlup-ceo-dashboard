/* Visual newsletter studio. Hidden while the database switch is off. */
(function (root) {
  var state = {
    on: false, loaded: false, drafts: [], templates: [], history: [],
    draft: null, options: { schools: [], programs: [], ranks: [], groups: [] },
    preview: 'desktop', confirm: false, image: null, saveNote: '', error: '',
  };
  var saveTimer = 0;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function api(ctx, path, opts) { return ctx.api(path, opts); }

  function schoolsOf(ctx) {
    var ids = (ctx.schools || []).map(function (row) { return row.id || row; });
    return ids.length ? ids : ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
  }

  function audienceFrom(ctx) {
    var draft = state.draft || {};
    var bag = draft.audience || {};
    return {
      locationIds: bag.locationIds && bag.locationIds.length ? bag.locationIds : schoolsOf(ctx).slice(0, 1),
      includeMembers: bag.includeMembers !== false,
      includeLeads: bag.includeLeads === true,
      memberIds: bag.memberIds || [],
      leadIds: bag.leadIds || [],
      groupIds: bag.groupIds || [],
      programs: bag.programs || [],
      ranks: bag.ranks || [],
    };
  }

  function pull(ctx) {
    if (!ctx.live) return Promise.resolve();
    return api(ctx, '/v1/newsletters/status').then(function (res) {
      state.on = !!(res.ok && res.body && res.body.on);
      state.loaded = true;
      if (!state.on) { ctx.render(); return; }
      return Promise.all([
        api(ctx, '/v1/newsletters'),
        api(ctx, '/v1/newsletters/templates'),
        api(ctx, '/v1/newsletters/history'),
        api(ctx, '/v1/newsletters/audience/options'),
      ]).then(function (rows) {
        state.drafts = (rows[0].body && rows[0].body.drafts) || [];
        state.templates = rows[1].body || { starters: [], templates: [] };
        state.history = (rows[2].body && rows[2].body.sends) || [];
        state.options = rows[3].body || state.options;
        if (!state.draft && state.drafts[0]) state.draft = state.drafts[0];
        ctx.render();
      });
    });
  }

  function saveSoon(ctx) {
    state.saveNote = 'Saving…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { save(ctx); }, 700);
  }

  function editorHtml() {
    var el = root.document.getElementById('nl-editor');
    var html = el ? el.innerHTML : (state.draft && state.draft.html) || '';
    return html.replace(/<img\b[^>]*>/gi, function (tag) {
      var id = (tag.match(/data-nl-image="([0-9a-f-]{36})"/i) || [])[1];
      if (!id) return tag;
      return tag.replace(/\ssrc="[^"]*"/i, ' src="/v1/newsletters/images/' + id + '"');
    });
  }

  function apiRaw(path, blob, type) {
    var ui = root.CrmUi;
    var headers = { 'content-type': type || 'image/jpeg' };
    var bearer = ui && (ui.firebaseIdToken && ui.firebaseIdToken() || ui.token && ui.token());
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    var base = ui && ui.liveApi ? ui.liveApi() : '';
    return fetch(base + path, { method: 'PUT', headers: headers, body: blob }).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (err) { body = null; }
        return { ok: res.ok, status: res.status, body: body };
      });
    });
  }

  function hydrateImages(ctx) {
    var editor = root.document.getElementById('nl-editor');
    if (!editor) return;
    editor.querySelectorAll('img[data-nl-image], img[src^="/v1/newsletters/images/"]').forEach(function (img) {
      var id = img.getAttribute('data-nl-image') || (img.getAttribute('src') || '').split('/').pop();
      if (!id) return;
      img.setAttribute('data-nl-image', id);
      var ui = root.CrmUi;
      var headers = {};
      var bearer = ui && (ui.firebaseIdToken && ui.firebaseIdToken() || ui.token && ui.token());
      if (bearer) headers.authorization = 'Bearer ' + bearer;
      var base = ui && ui.liveApi ? ui.liveApi() : '';
      fetch(base + '/v1/newsletters/images/' + id, { headers: headers }).then(function (res) { return res.ok ? res.blob() : null; }).then(function (blob) {
        if (blob) img.src = URL.createObjectURL(blob);
      });
    });
  }

  function save(ctx) {
    if (!state.draft) return Promise.resolve();
    var subject = (root.document.getElementById('nl-subject') || {}).value || state.draft.subject;
    return api(ctx, '/v1/newsletters/' + state.draft.id, {
      method: 'PATCH',
      body: { subject: subject, html: editorHtml(), brand: state.draft.brand, audience: audienceFrom(ctx) },
    }).then(function (res) {
      if (res.ok) { state.draft = res.body.draft; state.saveNote = 'Saved'; state.error = ''; }
      else state.error = (res.body && res.body.error && res.body.error.message) || 'Could not save.';
      var note = root.document.getElementById('nl-save');
      if (note) note.textContent = state.saveNote;
    });
  }

  function insertHtml(html) {
    root.document.getElementById('nl-editor').focus();
    root.document.execCommand('insertHTML', false, html);
  }

  function resizeImage(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function () {
        var edge = Math.max(img.width, img.height);
        var scale = edge > 1600 ? 1600 / edge : 1;
        var canvas = root.document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function (blob) {
          URL.revokeObjectURL(url);
          if (!blob) reject(new Error('bad'));
          else resolve(blob);
        }, 'image/jpeg', 0.86);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('bad')); };
      img.src = url;
    });
  }

  function upload(ctx, file) {
    return resizeImage(file).then(function (blob) {
      return apiRaw('/v1/newsletters/images', blob, 'image/jpeg');
    }).then(function (res) {
      if (!res.ok) throw new Error((res.body && res.body.error && res.body.error.message) || 'Upload failed.');
      insertHtml('<img src="' + res.body.url + '" alt="" width="480" data-nl-image="' + res.body.id + '">');
      saveSoon(ctx);
    }).catch(function (err) {
      state.error = err.message || 'That image could not be added.';
      ctx.render();
    });
  }

  function selectedImage() {
    return state.image && root.document.body.contains(state.image) ? state.image : null;
  }

  function html() {
    if (!state.loaded) return '<section class="nl-studio"><h1>Newsletters</h1><p class="nl-lede">Checking whether newsletters are on.</p></section>';
    if (!state.on) return '';
    var draft = state.draft;
    var aud = draft ? audienceFrom({ schools: state.options.schools.map(function (id) { return { id: id }; }) }) : null;
    var starters = (state.templates.starters || []).map(function (row) {
      return '<button type="button" data-nl="starter" data-brand="' + esc(row.brand) + '">' + esc(row.name) + '</button>';
    }).join('');
    var saved = (state.templates.templates || []).map(function (row) {
      return '<button type="button" data-nl="use-template" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('');
    var drafts = state.drafts.map(function (row) {
      return '<button type="button" class="' + (draft && draft.id === row.id ? 'on' : '') + '" data-nl="open" data-id="' + esc(row.id) + '">' +
        esc(row.subject || 'Untitled') + '<div class="nl-meta">' + esc(row.status) + '</div></button>';
    }).join('');
    var history = state.history.map(function (row) {
      return '<button type="button" data-nl="history" data-id="' + esc(row.id) + '">' + esc(row.subject) +
        '<div class="nl-meta">' + esc(row.status) + ' · ' + esc(row.sent_count) + ' sent</div></button>';
    }).join('');
    var schoolChips = (state.options.schools || []).map(function (id) {
      var on = aud && aud.locationIds.indexOf(id) >= 0;
      return '<button type="button" class="nl-chip' + (on ? ' on' : '') + '" data-nl="school" data-id="' + esc(id) + '">' + esc(id) + '</button>';
    }).join('');
    return '<section class="nl-studio">' +
      '<h1>Newsletters</h1><p class="nl-lede">Write once, preview on a phone or a computer, then send or schedule in Chicago time.</p>' +
      (state.error ? '<p class="nl-meta">' + esc(state.error) + '</p>' : '') +
      '<div class="nl-layout">' +
      '<aside class="nl-card"><h2>Drafts</h2><div class="nl-list">' +
      '<button type="button" data-nl="new" data-brand="lvlup">New LVLUP newsletter</button>' +
      '<button type="button" data-nl="new" data-brand="goninja">New Go Ninja newsletter</button>' +
      drafts + '</div><h2>Templates</h2><div class="nl-list">' + starters + saved +
      '<button type="button" data-nl="save-template">Save as template</button></div>' +
      '<h2>Sent</h2><div class="nl-list">' + (history || '<p class="nl-meta">Nothing sent yet.</p>') + '</div></aside>' +
      '<div class="nl-card">' +
      (draft ? (
        '<label class="nl-field">Subject<input id="nl-subject" maxlength="200" value="' + esc(draft.subject) + '"></label>' +
        '<div class="nl-toolbar">' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h1">H1</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h2">H2</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="bold">B</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="italic">I</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="insertUnorderedList">List</button>' +
        '<button type="button" class="nl-tool" data-nl="link">Link</button>' +
        '<button type="button" class="nl-tool" data-nl="button">Button</button>' +
        '<button type="button" class="nl-tool" data-nl="first">{first}</button>' +
        '<button type="button" class="nl-tool" data-nl="pick-image">Image</button>' +
        '</div>' +
        '<div class="nl-image-bar' + (state.image ? ' on' : '') + '" id="nl-image-bar">' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="240">Small</button>' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="480">Medium</button>' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="600">Wide</button>' +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="left">Left</button>' +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="center">Center</button>' +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="right">Right</button>' +
        '<button type="button" class="nl-tool" data-nl="img-alt">Alt text</button>' +
        '<button type="button" class="nl-tool" data-nl="img-link">Image link</button>' +
        '</div>' +
        '<div id="nl-editor" class="nl-editor" contenteditable="true">' + (draft.html || '') + '</div>' +
        '<div class="nl-drop" id="nl-drop">Drop or paste an image here. You can also choose one from this computer or phone.</div>' +
        '<input id="nl-file" type="file" accept="image/jpeg,image/png,image/webp,image/heic" hidden>' +
        '<p class="nl-meta" id="nl-save">' + esc(state.saveNote || 'Drafts save as you type.') + '</p>' +
        '<div class="nl-actions">' +
        '<button type="button" class="big" data-nl="preview" data-mode="desktop">Desktop preview</button>' +
        '<button type="button" class="big" data-nl="preview" data-mode="phone">Phone preview</button>' +
        '<button type="button" class="big" data-nl="test">Send a test to me</button>' +
        '<button type="button" class="big" data-nl="ask-send">Send now</button>' +
        '<button type="button" class="big" data-nl="duplicate">Duplicate</button>' +
        (draft.status === 'scheduled' ? '<button type="button" class="big" data-nl="cancel">Cancel schedule</button>' : '') +
        '</div>' +
        '<label class="nl-field">Schedule in America/Chicago<input id="nl-when" type="datetime-local"></label>' +
        '<button type="button" class="big" data-nl="ask-schedule">Schedule</button>' +
        (state.confirm ? '<div class="nl-confirm"><p>Send this newsletter to ' + esc(state.confirmCount || 0) + ' addresses?</p>' +
          '<button type="button" class="big primary" data-nl="confirm-send">Yes, send</button> ' +
          '<button type="button" class="big" data-nl="confirm-no">Keep editing</button></div>' : '') +
        '<iframe id="nl-preview" class="nl-preview-frame' + (state.preview === 'phone' ? ' phone' : '') + '" title="Newsletter preview" sandbox=""></iframe>'
      ) : '<p class="nl-lede">Start a newsletter from a branded template.</p>') +
      '</div>' +
      '<aside class="nl-card nl-side"><h2>Audience</h2>' +
      '<div class="nl-toolbar">' + schoolChips + '</div>' +
      '<label class="nl-field"><span><input id="nl-members" type="checkbox"' + (!aud || aud.includeMembers ? ' checked' : '') + '> Members</span></label>' +
      '<label class="nl-field"><span><input id="nl-leads" type="checkbox"' + (aud && aud.includeLeads ? ' checked' : '') + '> Leads</span></label>' +
      '<label class="nl-field">Program<select id="nl-program"><option value="">Any program</option>' +
      (state.options.programs || []).map(function (name) { return '<option' + (aud && aud.programs[0] === name ? ' selected' : '') + '>' + esc(name) + '</option>'; }).join('') +
      '</select></label>' +
      '<label class="nl-field">Rank<select id="nl-rank"><option value="">Any rank</option>' +
      (state.options.ranks || []).map(function (name) { return '<option' + (aud && aud.ranks[0] === name ? ' selected' : '') + '>' + esc(name) + '</option>'; }).join('') +
      '</select></label>' +
      '<label class="nl-field">Saved group<select id="nl-group"><option value="">No saved group</option>' +
      (state.options.groups || []).map(function (row) { return '<option value="' + esc(row.id) + '"' + (aud && aud.groupIds[0] === row.id ? ' selected' : '') + '>' + esc(row.name) + '</option>'; }).join('') +
      '</select></label>' +
      '<button type="button" class="big" data-nl="count">Show recipient count</button>' +
      '<p class="nl-meta" id="nl-count"></p>' +
      '<h2>History</h2><p class="nl-meta">Opens and clicks appear when the mail service reports them. Bounces and unsubscribes stay off the next send.</p>' +
      '</aside></div></section>';
  }

  function collectAudience(ctx) {
    var aud = audienceFrom(ctx);
    var members = root.document.getElementById('nl-members');
    var leads = root.document.getElementById('nl-leads');
    var program = root.document.getElementById('nl-program');
    var rank = root.document.getElementById('nl-rank');
    var group = root.document.getElementById('nl-group');
    aud.includeMembers = !members || members.checked;
    aud.includeLeads = !!(leads && leads.checked);
    aud.programs = program && program.value ? [program.value] : [];
    aud.ranks = rank && rank.value ? [rank.value] : [];
    aud.groupIds = group && group.value ? [group.value] : [];
    if (state.draft) state.draft.audience = aud;
    return aud;
  }

  function bind(ctx) {
    var editor = root.document.getElementById('nl-editor');
    if (editor) {
      editor.addEventListener('input', function () { saveSoon(ctx); });
      editor.addEventListener('click', function (event) {
        var img = event.target && event.target.closest ? event.target.closest('img') : null;
        state.image = img;
        editor.querySelectorAll('img').forEach(function (node) { node.classList.toggle('nl-on', node === img); });
        var bar = root.document.getElementById('nl-image-bar');
        if (bar) bar.classList.toggle('on', !!img);
      });
      editor.addEventListener('paste', function (event) {
        var items = event.clipboardData && event.clipboardData.items;
        if (!items) return;
        for (var i = 0; i < items.length; i += 1) {
          if (items[i].type.indexOf('image/') === 0) {
            event.preventDefault();
            upload(ctx, items[i].getAsFile());
          }
        }
      });
    }
    var drop = root.document.getElementById('nl-drop');
    if (drop) {
      drop.addEventListener('dragover', function (event) { event.preventDefault(); drop.classList.add('on'); });
      drop.addEventListener('dragleave', function () { drop.classList.remove('on'); });
      drop.addEventListener('drop', function (event) {
        event.preventDefault();
        drop.classList.remove('on');
        var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
        if (file) upload(ctx, file);
      });
    }
    var file = root.document.getElementById('nl-file');
    if (file) file.addEventListener('change', function () { if (file.files[0]) upload(ctx, file.files[0]); });
    hydrateImages(ctx);
    var subject = root.document.getElementById('nl-subject');
    if (subject) subject.addEventListener('input', function () { saveSoon(ctx); });
  }

  function handle(ctx, el) {
    var act = el.getAttribute('data-nl');
    if (!act) return false;
    if (act === 'new') {
      return api(ctx, '/v1/newsletters', { method: 'POST', body: { brand: el.getAttribute('data-brand') } }).then(function (res) {
        if (res.ok) { state.draft = res.body.draft; state.drafts.unshift(res.body.draft); }
        ctx.render();
      });
    }
    if (act === 'open') {
      return api(ctx, '/v1/newsletters/' + el.getAttribute('data-id')).then(function (res) {
        if (res.ok) state.draft = res.body.draft;
        ctx.render();
      });
    }
    if (act === 'cmd') {
      root.document.execCommand(el.getAttribute('data-cmd'), false, el.getAttribute('data-val') || null);
      saveSoon(ctx);
      return true;
    }
    if (act === 'link' || act === 'button') {
      var href = root.prompt('Link address, starting with https://');
      if (href && /^https:\/\//i.test(href)) {
        if (act === 'button') insertHtml('<a class="nl-btn" href="' + esc(href) + '">Read more</a>');
        else root.document.execCommand('createLink', false, href);
        saveSoon(ctx);
      }
      return true;
    }
    if (act === 'first') { insertHtml('{first}'); saveSoon(ctx); return true; }
    if (act === 'pick-image') { root.document.getElementById('nl-file').click(); return true; }
    if (act === 'img-w' && selectedImage()) { selectedImage().setAttribute('width', el.getAttribute('data-w')); saveSoon(ctx); return true; }
    if (act === 'img-align' && selectedImage()) {
      var align = el.getAttribute('data-align');
      selectedImage().style.display = 'block';
      selectedImage().style.marginLeft = align === 'right' || align === 'center' ? 'auto' : '0';
      selectedImage().style.marginRight = align === 'left' || align === 'center' ? 'auto' : '0';
      saveSoon(ctx);
      return true;
    }
    if (act === 'img-alt' && selectedImage()) {
      var alt = root.prompt('Alt text', selectedImage().getAttribute('alt') || '');
      if (alt != null) selectedImage().setAttribute('alt', alt);
      saveSoon(ctx);
      return true;
    }
    if (act === 'img-link' && selectedImage()) {
      var link = root.prompt('Image link, starting with https://');
      if (link && /^https:\/\//i.test(link)) {
        var img = selectedImage();
        if (img.parentNode && img.parentNode.tagName === 'A') img.parentNode.setAttribute('href', link);
        else img.outerHTML = '<a href="' + esc(link) + '">' + img.outerHTML + '</a>';
      }
      saveSoon(ctx);
      return true;
    }
    if (act === 'school') {
      var aud = collectAudience(ctx);
      var id = el.getAttribute('data-id');
      aud.locationIds = aud.locationIds.indexOf(id) >= 0 ? aud.locationIds.filter(function (row) { return row !== id; }) : aud.locationIds.concat([id]);
      if (!aud.locationIds.length) aud.locationIds = [id];
      state.draft.audience = aud;
      saveSoon(ctx);
      ctx.render();
      return true;
    }
    if (act === 'count' || act === 'preview') {
      if (act === 'preview') state.preview = el.getAttribute('data-mode') || 'desktop';
      return save(ctx).then(function () {
        return api(ctx, '/v1/newsletters/' + state.draft.id + '/preview', { method: 'POST', body: { audience: collectAudience(ctx), html: editorHtml() } });
      }).then(function (res) {
        var count = root.document.getElementById('nl-count');
        if (count && res.ok) count.textContent = res.body.recipientCount + ' addresses, families that share an email counted once. ' + (res.body.held || []).length + ' held.';
        var frame = root.document.getElementById('nl-preview');
        if (frame && res.ok) {
          frame.className = 'nl-preview-frame' + (state.preview === 'phone' ? ' phone' : '');
          frame.srcdoc = res.body.html || '';
        }
        if (!res.ok) state.error = (res.body && res.body.error && res.body.error.message) || 'Preview failed.';
      });
    }
    if (act === 'test') {
      return save(ctx).then(function () { return api(ctx, '/v1/newsletters/' + state.draft.id + '/test', { method: 'POST', body: {} }); })
        .then(function (res) { ctx.toast(res.ok && res.body.sent ? 'ok' : 'bad', res.ok && res.body.sent ? 'Test email sent to you.' : ((res.body && res.body.error && res.body.error.message) || 'The test did not send.')); });
    }
    if (act === 'ask-send' || act === 'ask-schedule') {
      state.pending = act === 'ask-schedule' ? 'schedule' : 'send';
      return save(ctx).then(function () {
        return api(ctx, '/v1/newsletters/' + state.draft.id + '/preview', { method: 'POST', body: { audience: collectAudience(ctx) } });
      }).then(function (res) {
        state.confirm = true;
        state.confirmCount = res.ok ? res.body.recipientCount : 0;
        ctx.render();
      });
    }
    if (act === 'confirm-no') { state.confirm = false; ctx.render(); return true; }
    if (act === 'confirm-send') {
      var path = state.pending === 'schedule' ? '/schedule' : '/send';
      var body = { confirm: true, audience: collectAudience(ctx), html: editorHtml(), subject: (root.document.getElementById('nl-subject') || {}).value };
      if (state.pending === 'schedule') body.scheduledLocal = String((root.document.getElementById('nl-when') || {}).value || '').slice(0, 16);
      return api(ctx, '/v1/newsletters/' + state.draft.id + path, { method: 'POST', body: body }).then(function (res) {
        state.confirm = false;
        ctx.toast(res.ok ? 'ok' : 'bad', res.ok ? (state.pending === 'schedule' ? 'Newsletter scheduled.' : 'Newsletter queued.') : ((res.body && res.body.error && res.body.error.message) || 'Nothing was sent.'));
        return pull(ctx);
      });
    }
    if (act === 'cancel') {
      return api(ctx, '/v1/newsletters/' + state.draft.id + '/cancel', { method: 'POST', body: {} }).then(function () { return pull(ctx); });
    }
    if (act === 'duplicate') {
      return api(ctx, '/v1/newsletters/' + state.draft.id + '/duplicate', { method: 'POST', body: {} }).then(function (res) {
        if (res.ok) state.draft = res.body.draft;
        return pull(ctx);
      });
    }
    if (act === 'save-template') {
      var name = root.prompt('Template name');
      if (!name) return true;
      return save(ctx).then(function () {
        return api(ctx, '/v1/newsletters/templates', { method: 'POST', body: { name: name, brand: state.draft.brand, subject: state.draft.subject, html: editorHtml() } });
      }).then(function () { return pull(ctx); });
    }
    if (act === 'starter') {
      var brand = el.getAttribute('data-brand');
      var starter = (state.templates.starters || []).filter(function (row) { return row.brand === brand; })[0];
      return api(ctx, '/v1/newsletters', { method: 'POST', body: { brand: brand, subject: starter && starter.subject, html: starter && starter.html } }).then(function (res) {
        if (res.ok) state.draft = res.body.draft;
        return pull(ctx);
      });
    }
    if (act === 'use-template') {
      var tpl = (state.templates.templates || []).filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (!tpl) return true;
      return api(ctx, '/v1/newsletters', { method: 'POST', body: { brand: tpl.brand, subject: tpl.subject, html: tpl.html } }).then(function (res) {
        if (res.ok) state.draft = res.body.draft;
        return pull(ctx);
      });
    }
    if (act === 'history') {
      return api(ctx, '/v1/newsletters/history/' + el.getAttribute('data-id')).then(function (res) {
        if (!res.ok) return;
        var lines = (res.body.recipients || []).map(function (row) {
          return row.email + ' · ' + row.status + (row.reason ? ' · ' + row.reason : '') + (row.opened_at ? ' · opened' : '') + (row.clicked_at ? ' · clicked' : '');
        }).join('\n');
        root.alert(lines || 'No recipients.');
      });
    }
    return false;
  }

  root.CrmNewsletterStudio = {
    on: function () { return state.on; },
    pull: pull,
    html: html,
    bind: bind,
    handle: handle,
  };
})(typeof window !== 'undefined' ? window : globalThis);
