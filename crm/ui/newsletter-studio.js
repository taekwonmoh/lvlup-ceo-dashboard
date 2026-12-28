/* Visual newsletter studio. Hidden while the database switch is off. */
(function (root) {
  var state = {
    on: false, loaded: false, drafts: [], templates: [], history: [],
    draft: null, options: { schools: [], programs: [], ranks: [], groups: [], presets: [], leadStatuses: [] },
    preview: 'desktop', confirm: false, image: null, saveNote: '', error: '',
    html: '', subject: '', dirty: false, saveSeq: 0, saving: 0,
    // Answers can come late. `drawn` is the newsletter whose boxes are on screen, `visit` goes up each
    // time another newsletter is opened, `openSeq` each time one is asked for, `historySeq` likewise.
    // `savesOnWay` holds, by newsletter id, the save that has not been answered yet.
    drawn: null, visit: 0, openSeq: 0, historySeq: 0, savesOnWay: {},
    source: false, sourceText: '', dialog: null, historyDetail: null,
    undo: [], redo: [], summary: null, locked: false,
    // The preview: the picture and the count come in two answers, so each has its own place here.
    previewSeq: 0, previewHtml: '', counting: false, countFailed: false, countWhy: '',
    // Tests on their way, by newsletter id. The note under the button belongs to the newsletter that is open.
    testing: {}, testNote: '',
  };
  var COUNT_WAIT_MS = 30000;
  var saveTimer = 0;
  var SCHOOLS = {
    waunakee: 'Waunakee', verona: 'Verona', eastmad: 'East Madison', deforest: 'DeForest',
    goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
  };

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

  function schoolName(id) {
    var row = (state.options.schools || []).filter(function (item) { return (item.id || item) === id; })[0];
    return (row && row.name) || SCHOOLS[id] || id;
  }

  function audienceFrom(ctx) {
    var draft = state.draft || {};
    var bag = draft.audience || {};
    return {
      locationIds: bag.locationIds && bag.locationIds.length ? bag.locationIds.slice() : schoolsOf(ctx).slice(0, 1),
      includeMembers: bag.includeMembers === true,
      includeLeads: bag.includeLeads === true,
      memberIds: bag.memberIds || [],
      leadIds: bag.leadIds || [],
      groupIds: bag.groupIds || [],
      programs: bag.programs || [],
      ranks: bag.ranks || [],
      presets: Array.isArray(bag.presets) ? bag.presets.slice() : [],
      leadStatuses: bag.leadStatuses && bag.leadStatuses.length ? bag.leadStatuses.slice() : ['new', 'booked', 'showed', 'no_show'],
    };
  }

  function capture() {
    // The boxes on screen are read only while they show the newsletter that is open. Right after
    // another one is opened they still hold the one before, until the page is drawn again.
    if (!state.draft || state.drawn !== state.draft.id) return;
    var editor = root.document.getElementById('nl-editor');
    var subject = root.document.getElementById('nl-subject');
    var source = root.document.getElementById('nl-source');
    if (source) state.sourceText = source.value;
    if (editor && !state.source) {
      var html = editorHtml();
      if (html !== state.html) remember(state.html);
      state.html = html;
    }
    if (subject) state.subject = subject.value;
  }

  function remember(html) {
    if (state.undo[state.undo.length - 1] === html) return;
    state.undo.push(html);
    if (state.undo.length > 40) state.undo.shift();
    state.redo = [];
  }

  function pull(ctx) {
    if (!ctx.live) return Promise.resolve();
    // A save that starts while the list is on its way makes the list older than the page.
    var saves = state.saveSeq;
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
        if (!state.draft && state.drafts[0]) openDraft(state.drafts[0]);
        else if (state.draft) {
          var fresh = state.drafts.filter(function (row) { return row.id === state.draft.id; })[0];
          if (fresh && !state.dirty && !state.saving && saves === state.saveSeq) openDraft(fresh);
        }
        ctx.render();
      });
    });
  }

  function openDraft(draft) {
    if (!state.draft || state.draft.id !== draft.id) {
      // Another newsletter: the picture, the count, the send question, and the test note are not this one's.
      state.previewSeq += 1;
      state.previewHtml = '';
      state.counting = false;
      state.countFailed = false;
      state.summary = null;
      state.confirm = false;
      state.confirmCount = 0;
      state.testNote = '';
      state.saveNote = '';
      state.visit += 1;
    }
    state.draft = draft;
    state.html = draft.html || '';
    state.subject = draft.subject || '';
    state.dirty = false;
    state.locked = draft.status === 'scheduled';
    state.undo = [];
    state.redo = [];
    state.source = false;
  }

  /** Is this newsletter the one that is open? An answer that comes late asks before it writes anything. */
  function isOpen(id) {
    return !!state.draft && state.draft.id === id;
  }

  /** The newsletter that is open now, to hold on to while an answer is on its way. */
  function mark() {
    var id = state.draft.id;
    var visit = state.visit;
    return {
      id: id,
      name: state.subject,
      /** Still open, and not left and come back to in between. */
      stayed: function () { return isOpen(id) && state.visit === visit; },
    };
  }

  /** Words about a newsletter. When another one is open by now, they are told with the name of the one they are about. */
  function tell(ctx, tone, about, text) {
    if (!ctx.toast) return;
    ctx.toast(tone, isOpen(about.id) ? text : '“' + (about.name || 'Your other newsletter') + '”: ' + text);
  }

  /**
   * Put another newsletter on screen. What was typed in the one being left and not yet sent to the
   * server is saved to it first, while its boxes are still there to read. Then the page is drawn,
   * so the boxes never show one newsletter while another is open.
   */
  function switchTo(ctx, draft) {
    if (state.draft && state.draft.id !== draft.id && saveTimer) save(ctx);
    openDraft(draft);
    ctx.render();
  }

  /** The words of the open newsletter as they stand now: the HTML view's text while that view is open, else the editor's. */
  function words() {
    return state.source ? state.sourceText : state.html;
  }

  function saveSoon(ctx) {
    if (state.locked) return;
    state.dirty = true;
    state.saveNote = 'Saving…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { saveTimer = 0; save(ctx); }, 700);
  }

  function editorHtml() {
    var el = root.document.getElementById('nl-editor');
    var html = el ? el.innerHTML : state.html;
    return html.replace(/<img\b[^>]*>/gi, function (tag) {
      var id = (tag.match(/data-nl-image="([0-9a-f-]{36})"/i) || [])[1];
      if (!id) return tag;
      return tag.replace(/\ssrc="[^"]*"/i, ' src="/v1/newsletters/images/' + id + '"');
    });
  }

  function hydrateImages() {
    var editor = root.document.getElementById('nl-editor');
    if (!editor) return;
    editor.querySelectorAll('img[data-nl-image], img[src^="/v1/newsletters/images/"]').forEach(function (img) {
      var id = img.getAttribute('data-nl-image') || (img.getAttribute('src') || '').split('/').pop();
      if (!id) return;
      img.setAttribute('data-nl-image', id);
      root.CrmEmailPictures.get('/v1/newsletters/images/' + id).then(function (url) {
        if (url) img.src = url;
      });
    });
  }

  function save(ctx) {
    // This save sends everything there is, so a save that was waiting for its turn is not needed.
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (!state.draft || state.locked) return Promise.resolve();
    capture();
    var seq = ++state.saveSeq;
    var saved = mark();
    var html = words();
    var subject = state.subject;
    var audience = state.draft.audience;
    state.saving += 1;
    var onWay = api(ctx, '/v1/newsletters/' + saved.id, {
      method: 'PATCH',
      body: { subject: subject, html: html, brand: state.draft.brand, audience: audience || audienceFrom(ctx) },
    });
    state.savesOnWay[saved.id] = onWay;
    return onWay.then(function (res) {
      state.saving -= 1;
      if (state.savesOnWay[saved.id] === onWay) delete state.savesOnWay[saved.id];
      if (!isOpen(saved.id)) {
        // Another newsletter is open now. Nothing of this answer is written into it: not the id, not
        // the words, not the audience, not a note. A save that failed is told with the name it was for.
        if (!res.ok) tell(ctx, 'bad', saved, (res.body && res.body.error && res.body.error.message) || 'Could not save.');
        return;
      }
      if (seq !== state.saveSeq) return;
      if (res.ok) {
        // Who gets it may have been changed while this save was on its way. That choice stays, and is saved next.
        var chosen = state.draft.audience;
        var same = chosen === audience;
        state.draft = res.body.draft;
        if (!same) state.draft.audience = chosen;
        if (!state.dirty || (words() === html && state.subject === subject && same)) state.dirty = false;
        state.saveNote = state.dirty ? 'Saving…' : 'Saved';
        state.error = '';
        if (state.dirty) saveSoon(ctx);
      } else state.error = (res.body && res.body.error && res.body.error.message) || 'Could not save.';
      var note = root.document.getElementById('nl-save');
      if (note) note.textContent = state.saveNote;
    });
  }

  function insertHtml(html) {
    var editor = root.document.getElementById('nl-editor');
    if (!editor) return;
    editor.focus();
    root.document.execCommand('insertHTML', false, html);
  }

  function upload(ctx, file) {
    // The picture belongs to the newsletter that was open when it was dropped, pasted or chosen.
    var into = mark();
    return root.CrmEmailPictures.prepare(file, 1600).then(function (blob) {
      return root.CrmEmailPictures.put('/v1/newsletters/images', blob);
    }).then(function (res) {
      if (!res.ok) throw new Error((res.body && res.body.error && res.body.error.message) || 'Upload failed.');
      if (!isOpen(into.id)) {
        // Another newsletter is open now. The picture is not put into it.
        tell(ctx, 'bad', into, 'The picture was not added, because another newsletter was opened. Open that newsletter and add it again.');
        return;
      }
      insertHtml('<img src="' + res.body.url + '" alt="" width="480" align="center" data-nl-image="' + res.body.id + '">');
      capture();
      saveSoon(ctx);
      hydrateImages();
    }).catch(function (err) {
      var why = err.message || 'That image could not be added.';
      if (!isOpen(into.id)) { tell(ctx, 'bad', into, why); return; }
      state.error = why;
      ctx.render();
    });
  }

  function selectedImage() {
    return state.image && root.document.body.contains(state.image) ? state.image : null;
  }

  function dialogHtml() {
    if (!state.dialog) return '';
    var d = state.dialog;
    return '<div class="nl-confirm" id="nl-dialog"><label class="nl-field">' + esc(d.label) +
      '<input id="nl-dialog-value" value="' + esc(d.value || '') + '"></label>' +
      '<button type="button" class="big primary" data-nl="dialog-ok">Save</button> ' +
      '<button type="button" class="big" data-nl="dialog-no">Cancel</button></div>';
  }

  function summaryText() {
    var s = state.summary;
    if (!s) return 'Choose who should receive this, then review the count before sending.';
    var schools = (s.schools || []).map(function (id) { return schoolName(id); }).join(', ');
    var bits = [];
    if (s.presets && s.presets.length) bits.push(s.presets.join(', '));
    if (s.members) bits.push('all active members');
    if (s.groups) bits.push('saved group');
    if (s.programs && s.programs.length) bits.push('program ' + s.programs.join(', '));
    if (s.ranks && s.ranks.length) bits.push('rank ' + s.ranks.join(', '));
    if (s.leads) bits.push('leads (' + (s.leadStatuses || []).join(', ') + ')');
    return s.ready + ' addresses at ' + schools + '. Families that share an email are counted once. ' +
      s.held + ' held back.' + (bits.length ? ' Audience: ' + bits.join('; ') + '.' : '');
  }

  /** What stands where the count goes: still counting, could not count (with a way to try again), or the count. */
  function countHtml() {
    if (state.counting) return 'Counting who gets this…';
    if (state.countFailed) {
      return esc((state.countWhy ? state.countWhy + ' ' : '') + 'Could not count who gets this. Try again.') +
        ' <button type="button" class="nl-quiet" data-nl="count">Count again</button>';
    }
    return esc(state.summary ? summaryText() : '');
  }

  function drawCount() {
    var count = root.document.getElementById('nl-count');
    if (count) count.innerHTML = countHtml();
  }

  function drawPicture(body) {
    state.previewHtml = body || '';
    var frame = root.document.getElementById('nl-preview');
    if (!frame) return;
    frame.className = 'nl-preview-frame' + (state.preview === 'phone' ? ' phone' : '');
    frame.srcdoc = state.previewHtml;
  }

  /** Is a test of the newsletter that is open still on its way? */
  function testing() {
    return !!(state.draft && state.testing[state.draft.id]);
  }

  function drawTest() {
    var note = root.document.getElementById('nl-test-note');
    if (note) note.textContent = state.testNote;
    var button = root.document.querySelector('[data-nl="test"]');
    if (button) {
      button.disabled = testing();
      button.textContent = testing() ? 'Sending the test…' : 'Send a test to me';
    }
  }

  function html(ctx) {
    if (!state.loaded) return '<section class="nl-studio"><h1>Newsletters</h1><p class="nl-lede">Checking whether newsletters are on.</p></section>';
    if (!state.on) return '';
    var draft = state.draft;
    var aud = draft ? audienceFrom({ schools: (state.options.schools || []).map(function (row) { return { id: row.id || row }; }) }) : null;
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
        '<div class="nl-meta">' + esc(row.status) + ' · ' + esc(row.sent_count) + ' sent' +
        (row.failed_count ? ' · ' + esc(row.failed_count) + ' need a look' : '') + '</div></button>';
    }).join('');
    var schoolChips = (state.options.schools || []).map(function (row) {
      var id = row.id || row;
      var on = aud && aud.locationIds.indexOf(id) >= 0;
      return '<button type="button" class="nl-chip' + (on ? ' on' : '') + '" data-nl="school" data-id="' + esc(id) + '">' + esc(schoolName(id)) + '</button>';
    }).join('');
    var presets = (state.options.presets || []).map(function (row) {
      var on = aud && aud.presets.indexOf(row.id) >= 0;
      return '<button type="button" class="nl-chip' + (on ? ' on' : '') + '" data-nl="preset" data-id="' + esc(row.id) + '">' + esc(row.name) + '</button>';
    }).join('');
    var leadStatuses = (state.options.leadStatuses || []).map(function (row) {
      var on = aud && aud.leadStatuses.indexOf(row.id) >= 0;
      return '<label class="nl-check"><input type="checkbox" data-nl="lead-status" data-id="' + esc(row.id) + '"' + (on ? ' checked' : '') + '> <span>' + esc(row.name) + '</span></label>';
    }).join('');
    if (!(aud && aud.includeLeads)) leadStatuses = '';
    var detail = '';
    if (state.historyDetail) {
      detail = '<div class="nl-confirm"><h2>Sent history</h2>' + (state.historyDetail.recipients || []).map(function (row) {
        return '<p class="nl-meta">' + esc(row.email) + ' · ' + esc(row.status) + (row.reason ? ' · ' + esc(row.reason) : '') +
          (row.opened_at ? ' · opened' : '') + (row.clicked_at ? ' · clicked' : '') + '</p>';
      }).join('') + '<button type="button" class="big" data-nl="history-close">Close</button></div>';
    }
    return '<section class="nl-studio">' +
      '<h1>Newsletters</h1><p class="nl-lede">Write once, preview on a phone or a computer, then send or schedule in Chicago time.</p>' +
      (state.error ? '<p class="nl-meta">' + esc(state.error) + '</p>' : '') +
      '<div class="nl-layout">' +
      '<aside class="nl-card nl-drafts"><details class="nl-drafts-box"' + ((state.draftsOpen || (root.innerWidth || 0) >= 1181) ? ' open' : '') + '><summary>Drafts and templates</summary><h2>Drafts</h2><div class="nl-list">' +
      '<button type="button" data-nl="new" data-brand="lvlup">New LVLUP newsletter</button>' +
      '<button type="button" data-nl="new" data-brand="goninja">New Go Ninja newsletter</button>' +
      drafts + '</div><h2>Templates</h2><div class="nl-list">' + starters + saved +
      '<button type="button" data-nl="save-template">Save as template</button></div>' +
      '<h2>Sent</h2><div class="nl-list">' + (history || '<p class="nl-meta">Nothing sent yet.</p>') + '</div>' + detail + '</details></aside>' +
      '<div class="nl-card">' +
      (draft ? (
        (state.locked ? '<p class="nl-meta">This newsletter is scheduled. Cancel the schedule to edit it, or change the time below.</p>' : '') +
        '<label class="nl-field">Subject<input id="nl-subject" maxlength="200" value="' + esc(state.subject || draft.subject) + '"' + (state.locked ? ' disabled' : '') + '></label>' +
        '<div class="nl-toolbar">' +
        '<button type="button" class="nl-tool" data-nl="undo">Undo</button>' +
        '<button type="button" class="nl-tool" data-nl="redo">Redo</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h1">H1</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h2">H2</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="bold">B</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="italic">I</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="insertUnorderedList">List</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyLeft">Left</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyCenter">Center</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyRight">Right</button>' +
        '<button type="button" class="nl-tool" data-nl="link">Link</button>' +
        '<button type="button" class="nl-tool" data-nl="button">Button</button>' +
        '<button type="button" class="nl-tool" data-nl="first">{first}</button>' +
        '<button type="button" class="nl-tool" data-nl="pick-image">Image</button>' +
        '<button type="button" class="nl-tool" data-nl="source">' + (state.source ? 'Editor' : 'HTML') + '</button>' +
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
        (state.source
          ? '<textarea id="nl-source" class="nl-editor">' + esc(state.sourceText || state.html) + '</textarea>'
          : '<div id="nl-editor" class="nl-editor" contenteditable="' + (state.locked ? 'false' : 'true') + '">' + (state.html || draft.html || '') + '</div>') +
        '<div class="nl-drop" id="nl-drop">Drop or paste an image here. You can also choose one from this computer or phone.</div>' +
        '<input id="nl-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>' +
        '<p class="nl-meta" id="nl-save">' + esc(state.saveNote || 'Drafts save as you type.') + '</p>' +
        dialogHtml() +
        '<div class="nl-send">' +
        '<div class="nl-actions">' +
        '<button type="button" class="nl-quiet" data-nl="preview" data-mode="desktop">Desktop preview</button>' +
        '<button type="button" class="nl-quiet" data-nl="preview" data-mode="phone">Phone preview</button>' +
        '<button type="button" class="nl-quiet" data-nl="test"' + (testing() ? ' disabled' : '') + '>' + (testing() ? 'Sending the test…' : 'Send a test to me') + '</button>' +
        '<button type="button" class="nl-quiet" data-nl="duplicate">Duplicate</button>' +
        (draft.status === 'scheduled' ? '<button type="button" class="nl-quiet" data-nl="cancel">Cancel schedule</button>' : '') +
        (draft.status === 'attention' ? '<button type="button" class="nl-quiet" data-nl="retry-uncertain">Review uncertain deliveries</button>' : '') +
        '</div>' +
        '<p class="nl-note" id="nl-test-note" role="status">' + esc(state.testNote) + '</p>' +
        '<label class="nl-field">Schedule in America/Chicago<input id="nl-when" type="datetime-local" value="' + esc(draft.scheduledLocal || draft.scheduled_local || '') + '"></label>' +
        '<div class="nl-actions">' +
        '<button type="button" class="nl-quiet" data-nl="' + (state.locked ? 'reschedule' : 'ask-schedule') + '">' + (state.locked ? 'Change schedule time' : 'Schedule') + '</button>' +
        '<button type="button" class="nl-primary" data-nl="ask-send">Send</button>' +
        '</div></div>' +
        (state.confirm ? '<div class="nl-confirm"><p>' + esc(summaryText()) + '</p><p>Send this newsletter to ' + esc(state.confirmCount || 0) + ' addresses?</p>' +
          '<button type="button" class="big primary" data-nl="confirm-send">Yes, send</button> ' +
          '<button type="button" class="big" data-nl="confirm-no">Keep editing</button></div>' : '') +
        '<iframe id="nl-preview" class="nl-preview-frame' + (state.preview === 'phone' ? ' phone' : '') + '" title="Newsletter preview" sandbox=""></iframe>'
      ) : '<p class="nl-lede">Start a newsletter from a branded template.</p>') +
      '</div>' +
      '<aside class="nl-card nl-side"><h2>Audience</h2>' +
      '<div class="nl-toolbar">' + schoolChips + '</div>' +
      '<p class="nl-meta">Built-in audiences</p><div class="nl-toolbar">' + presets + '</div>' +
      '<label class="nl-check"><input id="nl-members" type="checkbox"' + (aud && aud.includeMembers ? ' checked' : '') + '> <span>All active members</span></label>' +
      '<label class="nl-check"><input id="nl-leads" type="checkbox"' + (aud && aud.includeLeads ? ' checked' : '') + '> <span>Leads</span></label>' +
      leadStatuses +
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
      '<p class="nl-meta" id="nl-count" role="status">' + countHtml() + '</p>' +
      '<h2>History</h2><p class="nl-meta">Opens and clicks appear when the mail service reports them. Bounces, unsubscribes, and unclear deliveries stay visible here.</p>' +
      '</aside></div></section>';
  }

  function collectAudience(ctx) {
    capture();
    var aud = audienceFrom(ctx);
    var members = root.document.getElementById('nl-members');
    var leads = root.document.getElementById('nl-leads');
    var program = root.document.getElementById('nl-program');
    var rank = root.document.getElementById('nl-rank');
    var group = root.document.getElementById('nl-group');
    aud.includeMembers = !!(members && members.checked);
    aud.includeLeads = !!(leads && leads.checked);
    aud.programs = program && program.value ? [program.value] : [];
    aud.ranks = rank && rank.value ? [rank.value] : [];
    aud.groupIds = group && group.value ? [group.value] : [];
    if (aud.groupIds.length && !aud.includeMembers) aud.presets = aud.presets;
    var statuses = [];
    root.document.querySelectorAll('[data-nl="lead-status"]').forEach(function (box) {
      if (box.checked) statuses.push(box.getAttribute('data-id'));
    });
    if (statuses.length) aud.leadStatuses = statuses;
    if (state.draft) state.draft.audience = aud;
    return aud;
  }

  function bind(ctx) {
    // The page has just been drawn: the boxes on screen are those of the newsletter that is open.
    state.drawn = state.draft ? state.draft.id : null;
    var editor = root.document.getElementById('nl-editor');
    if (editor) {
      editor.addEventListener('input', function () { state.dirty = true; saveSoon(ctx); });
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
    // The page was drawn again (a note at the top does that). The picture stays.
    var frame = root.document.getElementById('nl-preview');
    if (frame && state.previewHtml) frame.srcdoc = state.previewHtml;
    var file = root.document.getElementById('nl-file');
    if (file) file.addEventListener('change', function () { if (file.files[0]) upload(ctx, file.files[0]); });
    hydrateImages();
    var subject = root.document.getElementById('nl-subject');
    if (subject) subject.addEventListener('input', function () { state.subject = subject.value; state.dirty = true; saveSoon(ctx); });
    var leadsBox = root.document.getElementById('nl-leads');
    if (leadsBox) leadsBox.addEventListener('change', function () {
      collectAudience(ctx);
      state.dirty = true;
      saveSoon(ctx);
      ctx.render();
    });
    var membersBox = root.document.getElementById('nl-members');
    if (membersBox) membersBox.addEventListener('change', function () {
      collectAudience(ctx);
      state.dirty = true;
      saveSoon(ctx);
    });
    ['nl-program', 'nl-rank'].forEach(function (id) {
      var field = root.document.getElementById(id);
      if (field) field.addEventListener('change', function () {
        collectAudience(ctx);
        state.dirty = true;
        saveSoon(ctx);
      });
    });
    var draftsBox = root.document.querySelector('.nl-drafts-box');
    if (draftsBox) draftsBox.addEventListener('toggle', function () { state.draftsOpen = draftsBox.open; });
    var group = root.document.getElementById('nl-group');
    if (group) group.addEventListener('change', function () {
      var aud = collectAudience(ctx);
      if (group.value) { aud.includeMembers = false; aud.presets = []; }
      state.draft.audience = aud;
      saveSoon(ctx);
      ctx.render();
    });
  }

  function applyDialog() {
    var d = state.dialog;
    var value = String((root.document.getElementById('nl-dialog-value') || {}).value || '').trim();
    state.dialog = null;
    if (!d) return;
    if (d.kind === 'link' || d.kind === 'button') {
      if (/^https:\/\//i.test(value)) {
        if (d.kind === 'button') insertHtml('<a class="nl-btn" href="' + esc(value) + '">Read more</a>');
        else root.document.execCommand('createLink', false, value);
      }
    } else if (d.kind === 'alt' && selectedImage()) selectedImage().setAttribute('alt', value);
    else if (d.kind === 'img-link' && selectedImage() && /^https:\/\//i.test(value)) {
      var img = selectedImage();
      if (img.parentNode && img.parentNode.tagName === 'A') img.parentNode.setAttribute('href', value);
      else img.outerHTML = '<a href="' + esc(value) + '">' + img.outerHTML + '</a>';
    } else if (d.kind === 'template') state.templateName = value;
    capture();
  }

  /**
   * A newsletter that was just made (new, from a template, or a copy). It opens only if nothing else
   * was opened or asked for while it was being made. Otherwise it waits in Drafts, and a note says so.
   */
  function made(ctx, res, asked, copyOf) {
    if (res.ok && asked === state.openSeq) switchTo(ctx, res.body.draft);
    else if (res.ok && ctx.toast) ctx.toast('ok', copyOf ? '“' + (copyOf.name || 'Your other newsletter') + '”: The copy is in Drafts.' : 'Your new newsletter is in Drafts.');
    return pull(ctx);
  }

  function handle(ctx, el) {
    var act = el.getAttribute('data-nl');
    if (!act) return false;
    capture();
    if (act === 'new' || act === 'starter') {
      var brand = el.getAttribute('data-brand');
      var starter = (state.templates.starters || []).filter(function (row) { return row.brand === brand; })[0];
      var newAsked = ++state.openSeq;
      return api(ctx, '/v1/newsletters', { method: 'POST', body: { brand: brand, subject: starter && starter.subject, html: starter && starter.html } }).then(function (res) {
        return made(ctx, res, newAsked, null);
      });
    }
    if (act === 'open') {
      var openAsked = ++state.openSeq;
      var openId = el.getAttribute('data-id');
      // A save of that newsletter may still be on its way, when it was left a moment ago. It is read
      // after that save has been answered, so it opens with what was saved and not with what was there before.
      var read = function () { return api(ctx, '/v1/newsletters/' + openId); };
      return (state.savesOnWay[openId] || Promise.resolve()).then(read, read).then(function (res) {
        // Another one was asked for after this one. That one opens, whichever answer comes first.
        if (openAsked !== state.openSeq) return;
        if (res.ok) switchTo(ctx, res.body.draft);
        else ctx.render();
      });
    }
    if (act === 'undo' && state.undo.length) {
      state.redo.push(state.html);
      state.html = state.undo.pop();
      state.dirty = true;
      ctx.render();
      saveSoon(ctx);
      return true;
    }
    if (act === 'redo' && state.redo.length) {
      state.undo.push(state.html);
      state.html = state.redo.pop();
      state.dirty = true;
      ctx.render();
      saveSoon(ctx);
      return true;
    }
    if (act === 'cmd') {
      remember(state.html);
      root.document.execCommand(el.getAttribute('data-cmd'), false, el.getAttribute('data-val') || null);
      capture();
      saveSoon(ctx);
      return true;
    }
    if (act === 'link' || act === 'button') { state.dialog = { kind: act, label: 'Link address, starting with https://', value: 'https://' }; ctx.render(); return true; }
    if (act === 'first') { insertHtml('{first}'); saveSoon(ctx); return true; }
    if (act === 'pick-image') { root.document.getElementById('nl-file').click(); return true; }
    if (act === 'source') {
      if (state.source) { state.html = state.sourceText; state.source = false; }
      else { state.sourceText = state.html; state.source = true; }
      ctx.render();
      return true;
    }
    if (act === 'dialog-ok') {
      var kind = state.dialog && state.dialog.kind;
      applyDialog();
      if (kind === 'template' && state.templateName) return handle(ctx, { getAttribute: function () { return 'save-template'; } });
      saveSoon(ctx);
      ctx.render();
      return true;
    }
    if (act === 'dialog-no') { state.dialog = null; ctx.render(); return true; }
    if (act === 'img-w' && selectedImage()) { selectedImage().setAttribute('width', el.getAttribute('data-w')); capture(); saveSoon(ctx); return true; }
    if (act === 'img-align' && selectedImage()) {
      var align = el.getAttribute('data-align');
      var img = selectedImage();
      img.setAttribute('align', align);
      img.style.display = 'block';
      img.style.marginLeft = align === 'right' || align === 'center' ? 'auto' : '0';
      img.style.marginRight = align === 'left' || align === 'center' ? 'auto' : '0';
      capture();
      saveSoon(ctx);
      return true;
    }
    if (act === 'img-alt' && selectedImage()) { state.dialog = { kind: 'alt', label: 'Alt text', value: selectedImage().getAttribute('alt') || '' }; ctx.render(); return true; }
    if (act === 'img-link' && selectedImage()) { state.dialog = { kind: 'img-link', label: 'Image link, starting with https://', value: 'https://' }; ctx.render(); return true; }
    if (act === 'school' || act === 'preset') {
      if (state.locked) return true;
      var aud = collectAudience(ctx);
      var id = el.getAttribute('data-id');
      if (act === 'school') {
        aud.locationIds = aud.locationIds.indexOf(id) >= 0 ? aud.locationIds.filter(function (row) { return row !== id; }) : aud.locationIds.concat([id]);
        if (!aud.locationIds.length) aud.locationIds = [id];
      } else {
        aud.presets = aud.presets.indexOf(id) >= 0 ? aud.presets.filter(function (row) { return row !== id; }) : [id];
        if (aud.presets.length) aud.includeMembers = false;
      }
      state.draft.audience = aud;
      state.dirty = true;
      saveSoon(ctx);
      ctx.render();
      return true;
    }
    if (act === 'count' || act === 'preview') {
      if (act === 'preview') state.preview = el.getAttribute('data-mode') || 'desktop';
      var seq = ++state.previewSeq;
      var current = function () { return seq === state.previewSeq; };
      state.counting = true;
      state.countFailed = false;
      state.countWhy = '';
      drawCount();
      var run = state.locked ? Promise.resolve() : save(ctx);
      return run.then(function () {
        // The save came back after another newsletter was opened: that one was not asked about.
        if (!current()) return;
        var path = '/v1/newsletters/' + state.draft.id + '/preview';
        var body = { audience: collectAudience(ctx), html: words() };
        var noPicture = false;
        var counted = null;
        // The picture does not wait for the count. Each is drawn when its own answer comes.
        // "Show recipient count" asks for both too, so the picture is never older than the words.
        var picture = api(ctx, path, {
          method: 'POST', body: { pictureOnly: true, audience: body.audience, html: body.html },
        }).then(function (res) {
          if (!current()) return;
          if (res.ok) { drawPicture(res.body.html); return; }
          // The count's answer holds a picture too.
          noPicture = true;
          if (counted) drawPicture(counted.html);
        });
        var failed = function (why) {
          state.counting = false;
          state.countFailed = true;
          state.countWhy = why || '';
          drawCount();
        };
        var slow = setTimeout(function () { if (current() && state.counting) failed(''); }, COUNT_WAIT_MS);
        var count = api(ctx, path, { method: 'POST', body: body }).then(function (res) {
          clearTimeout(slow);
          if (!current()) return;
          if (!res.ok) {
            // A reason the server gives in plain words (a school this login cannot open, a phone number in the text) is said as it is.
            failed(res.status >= 400 && res.status < 500 && res.body && res.body.error && res.body.error.message);
            return;
          }
          counted = res.body;
          state.counting = false;
          state.countFailed = false;
          state.summary = res.body.summary || { ready: res.body.recipientCount, held: (res.body.held || []).length, schools: body.audience.locationIds };
          state.confirmCount = res.body.recipientCount;
          if (noPicture) drawPicture(res.body.html);
          drawCount();
        });
        return Promise.all([picture, count]);
      });
    }
    if (act === 'test') {
      // One press, one test: a second press while the first is on its way does nothing.
      // The test belongs to the newsletter that was open when the button was pressed.
      var tested = state.draft.id;
      var testedName = state.subject;
      if (state.testing[tested]) return true;
      state.testing[tested] = true;
      state.testNote = '';
      drawTest();
      return save(ctx).then(function () { return api(ctx, '/v1/newsletters/' + tested + '/test', { method: 'POST', body: {} }); })
        .then(function (res) {
          var body = res.body || {};
          if (res.ok && body.sent && body.redirected) return 'Test sent to ' + body.to + ', the test inbox. Check that inbox.';
          if (res.ok && body.sent) return 'Test sent to ' + (body.to || 'your email') + '. Check your inbox.';
          if (res.ok) return body.message || 'The test did not send.';
          return (body.error && body.error.message) || (res.offline ? 'The test did not send. Check your connection and try again.' : 'The test did not send.');
        }, function () {
          return 'The test did not send.';
        }).then(function (note) {
          delete state.testing[tested];
          if (state.draft && state.draft.id === tested) {
            state.testNote = note;
            drawTest();
            return;
          }
          // Another newsletter is open now. The answer is not written under it; it is told with the name of the one it was for.
          capture();
          if (ctx.toast) ctx.toast(/^Test sent to /.test(note) ? 'ok' : 'bad', '“' + (testedName || 'Your other newsletter') + '”: ' + note);
        });
    }
    if (act === 'ask-send' || act === 'ask-schedule') {
      state.pending = act === 'ask-schedule' ? 'schedule' : 'send';
      // The question is asked only under the newsletter the button was pressed on, and only while it stays open.
      var asking = mark();
      return save(ctx).then(function () {
        if (!asking.stayed()) return null;
        return api(ctx, '/v1/newsletters/' + asking.id + '/preview', { method: 'POST', body: { audience: collectAudience(ctx) } });
      }).then(function (res) {
        if (!res || !asking.stayed()) return;
        state.confirm = true;
        state.confirmCount = res.ok ? res.body.recipientCount : 0;
        if (res.ok) state.summary = res.body.summary;
        ctx.render();
      });
    }
    if (act === 'confirm-no') { state.confirm = false; ctx.render(); return true; }
    if (act === 'confirm-send') {
      // The send, each further step of it, and what is said at the end all belong to the newsletter
      // that was open when "Yes, send" was pressed, whatever is open when the answers come.
      var sending = mark();
      var how = state.pending;
      var path = how === 'schedule' ? '/schedule' : '/send';
      // With HTML view open, the words are the ones in that view: the same words the draft was saved with.
      var body = { confirm: true, audience: collectAudience(ctx), html: words(), subject: state.subject };
      if (how === 'schedule') body.scheduledLocal = String((root.document.getElementById('nl-when') || {}).value || '').slice(0, 16);
      var lastRemaining = null;
      var stalls = 0;
      return api(ctx, '/v1/newsletters/' + sending.id + path, { method: 'POST', body: body }).then(function step(res) {
        if (res.ok && res.body && res.body.remaining > 0) {
          if (lastRemaining === res.body.remaining) stalls += 1;
          else stalls = 0;
          lastRemaining = res.body.remaining;
          if (stalls >= 2) {
            tell(ctx, 'bad', sending, 'Sending paused because no further addresses went out. The timer will keep trying.');
            return pull(ctx);
          }
          var wait = stalls ? 1500 : 0;
          return new Promise(function (resolve) { setTimeout(resolve, wait); }).then(function () {
            return api(ctx, '/v1/newsletters/' + sending.id + '/continue', { method: 'POST', body: {} });
          }).then(step);
        }
        if (sending.stayed()) state.confirm = false;
        tell(ctx, res.ok ? 'ok' : 'bad', sending, res.ok ? (how === 'schedule' ? 'Newsletter scheduled.' : 'Newsletter queued.') : ((res.body && res.body.error && res.body.error.message) || 'Nothing was sent.'));
        return pull(ctx);
      });
    }
    if (act === 'reschedule') {
      var moved = mark();
      var when = String((root.document.getElementById('nl-when') || {}).value || '').slice(0, 16);
      return api(ctx, '/v1/newsletters/' + moved.id + '/reschedule', { method: 'POST', body: { scheduledLocal: when } }).then(function (res) {
        tell(ctx, res.ok ? 'ok' : 'bad', moved, res.ok ? 'Schedule time updated.' : ((res.body && res.body.error && res.body.error.message) || 'The time was not changed.'));
        return pull(ctx);
      });
    }
    if (act === 'cancel') {
      var cancelled = mark();
      return api(ctx, '/v1/newsletters/' + cancelled.id + '/cancel', { method: 'POST', body: {} }).then(function (res) {
        // Only the newsletter whose schedule was cancelled is unlocked, and only when the server did cancel it.
        if (res.ok && isOpen(cancelled.id)) state.locked = false;
        return pull(ctx);
      });
    }
    if (act === 'duplicate') {
      var original = mark();
      var copyAsked = ++state.openSeq;
      return api(ctx, '/v1/newsletters/' + original.id + '/duplicate', { method: 'POST', body: {} }).then(function (res) {
        return made(ctx, res, copyAsked, original);
      });
    }
    if (act === 'save-template') {
      if (!state.templateName) { state.dialog = { kind: 'template', label: 'Template name', value: '' }; ctx.render(); return true; }
      var name = state.templateName;
      state.templateName = '';
      // The template is made from the newsletter that is open now, not from the one open when its save comes back.
      var saving = save(ctx);
      var template = { name: name, brand: state.draft.brand, subject: state.subject, html: words() };
      return saving.then(function () {
        return api(ctx, '/v1/newsletters/templates', { method: 'POST', body: template });
      }).then(function () { return pull(ctx); });
    }
    if (act === 'use-template') {
      var tpl = (state.templates.templates || []).filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
      if (!tpl) return true;
      var tplAsked = ++state.openSeq;
      return api(ctx, '/v1/newsletters', { method: 'POST', body: { brand: tpl.brand, subject: tpl.subject, html: tpl.html } }).then(function (res) {
        return made(ctx, res, tplAsked, null);
      });
    }
    if (act === 'history') {
      var historyAsked = ++state.historySeq;
      return api(ctx, '/v1/newsletters/history/' + el.getAttribute('data-id')).then(function (res) {
        // Another send was pressed after this one, or the list was closed: this answer is not shown.
        if (historyAsked !== state.historySeq) return;
        if (res.ok) state.historyDetail = res.body;
        ctx.render();
      });
    }
    if (act === 'history-close') { state.historySeq += 1; state.historyDetail = null; ctx.render(); return true; }
    if (act === 'retry-uncertain') {
      var retried = mark();
      return api(ctx, '/v1/newsletters/' + retried.id + '/retry-uncertain', { method: 'POST', body: {} }).then(function (res) {
        tell(ctx, res.ok ? 'ok' : 'bad', retried, res.ok ? ('Retried ' + (res.body.retried || 0) + '. Already sent ' + (res.body.reconciled || 0) + '.') : 'Uncertain deliveries were left as they are.');
        return pull(ctx);
      });
    }
    return false;
  }

  var renderHtml = html;
  root.CrmNewsletterStudio = {
    on: function () { return state.on; },
    pull: pull,
    html: function (ctx) { capture(); return renderHtml(ctx); },
    bind: bind,
    handle: handle,
  };
})(typeof window !== 'undefined' ? window : globalThis);
