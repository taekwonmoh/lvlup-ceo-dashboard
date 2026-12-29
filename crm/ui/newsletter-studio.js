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
    // The new editor tools (corner handles, banner, fonts, numbered lists, emoji, preview line).
    // They show only while their own switch is on. With it off the page is as it always was.
    rich: false, preheader: '', hadLine: false, range: null, emoji: false, banner: false,
    // A bot asked for the open newsletter to be sent. Only an owner is given this. `ask` is what the server
    // says about it, `askFor` the newsletter it is about, `askSure` the second question, `askBusy` a tap on its way.
    ask: null, askFor: '', askSeq: 0, askSure: false, askBusy: false, askNote: '',
  };
  /** The email column. A picture is never wider. */
  var COLUMN = 600;
  var IMAGE_MIN = 40;
  /** The same stacks the server keeps (newsletter-sanitize.ts). Any other font is dropped when the newsletter is saved. */
  var FONT_STACKS = {
    system: '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif',
    arial: 'Arial, Helvetica, sans-serif',
    georgia: 'Georgia, Times New Roman, Times, serif',
    times: 'Times New Roman, Times, serif',
    trebuchet: 'Trebuchet MS, Lucida Grande, Tahoma, sans-serif',
    verdana: 'Verdana, Geneva, sans-serif',
    mono: 'Courier New, Courier, monospace',
  };
  var FONT_NAMES = [['', 'Default font'], ['system', 'System'], ['arial', 'Arial'], ['georgia', 'Georgia'], ['times', 'Times'], ['trebuchet', 'Trebuchet'], ['verdana', 'Verdana'], ['mono', 'Monospace']];
  /** A list the way mail programs draw it well: the room for the bullets is a margin, which Outlook also reads. */
  var LIST_STYLE = 'margin:0 0 16px 24px;padding:0';
  var ITEM_STYLE = 'margin:0 0 6px 0';
  var EMOJI = ['😀', '😊', '🎉', '👏', '💪', '🥋', '🥷', '🏆', '🥇', '⭐', '🔥', '❤️', '👍', '🙌', '👋', '🙏', '📅', '⏰', '📍', '📣', '🎂', '🎁', '🎃', '🎄', '☀️', '❄️', '✅', '➡️', '👨‍👩‍👧', '🇺🇸'];
  /** The page as it was last drawn, for the listeners that are on the whole window. */
  var live = { ctx: null, watching: false, drag: null };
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

  function byId(id) { return root.document.getElementById(id); }

  /** A width a picture may have: whole pixels, never under 40, never wider than the email column. */
  function clampWidth(width) {
    var w = Math.round(Number(width) || 0);
    return Math.max(IMAGE_MIN, Math.min(COLUMN, w));
  }

  /**
   * The new width while a corner is dragged. The shape is kept: only the width is set, and the height
   * follows. The corner follows the finger on whichever of the two directions moved more. A centered
   * picture grows on both sides, so it grows twice as fast.
   */
  function resizedWidth(startWidth, startHeight, dx, dy, corner, centered) {
    var east = corner === 'ne' || corner === 'se';
    var south = corner === 'sw' || corner === 'se';
    var byX = east ? dx : -dx;
    var byY = (south ? dy : -dy) * (startHeight > 0 ? startWidth / startHeight : 1);
    var by = Math.abs(byX) >= Math.abs(byY) ? byX : byY;
    return clampWidth(startWidth + (centered ? by * 2 : by));
  }

  /** The style of a picture in the email. Outlook reads the width attribute, the others read this, and a phone shrinks it. */
  function imageStyle(width, align) {
    var full = width === 'full';
    return 'display:block;width:' + (full ? '100%' : clampWidth(width) + 'px') + ';max-width:' + (full ? COLUMN + 'px' : '100%') + ';height:auto;margin-left:' +
      (align === 'left' ? '0' : 'auto') + ';margin-right:' + (align === 'right' ? '0' : 'auto');
  }

  /** A picture on a line of its own. `width` is a number of pixels, or 'full' for a banner. The bot writes the same words (newsletter-doc.ts). */
  function imageHtml(id, src, alt, width, align) {
    var side = align === 'left' || align === 'right' ? align : 'center';
    return '<div align="' + side + '" style="text-align:' + side + '"><img src="' + esc(src) + '" alt="' + esc(String(alt || '').replace(/[<>"]/g, '')) + '" width="' +
      (width === 'full' ? COLUMN : clampWidth(width)) + '" data-nl-image="' + esc(id) + '" style="' + imageStyle(width, side) + '"></div>';
  }

  function bannerHtml(id, src, alt) { return imageHtml(id, src, alt, 'full', 'center'); }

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
    var line = root.document.getElementById('nl-preheader');
    if (line) state.preheader = line.value;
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
      state.rich = !!(state.on && res.body.rich === true);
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
        // Not waited for: the page is there first, and the box comes when its answer does.
        pullAsk(ctx);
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
      state.ask = null;
      state.askFor = '';
      state.askSure = false;
      state.askNote = '';
      state.askSeq += 1;
    }
    state.draft = draft;
    state.html = draft.html || '';
    state.subject = draft.subject || '';
    state.preheader = draft.preheader || '';
    // A bot can write a preview line while the editor switch is off. Then the person sees it and can change it.
    state.hadLine = !!draft.preheader;
    state.range = null;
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
    pullAsk(ctx);
  }

  /**
   * What a bot asked about the open newsletter, read again from the server: who asked, whether the
   * newsletter is still the one it asked about, and how many addresses it goes to now. Asked only for
   * a newsletter a bot wrote that is still a draft. The server answers nothing to anybody but an owner.
   */
  function pullAsk(ctx) {
    var draft = state.draft;
    if (!draft || !draft.botPrepared || draft.status !== 'draft') {
      if (state.ask) { state.ask = null; state.askSure = false; ctx.render(); }
      return Promise.resolve();
    }
    var id = draft.id;
    var asked = ++state.askSeq;
    return api(ctx, '/v1/newsletters/' + id + '/bot-send').then(function (res) {
      if (asked !== state.askSeq || !isOpen(id)) return;
      var before = JSON.stringify([state.askFor, state.ask]);
      state.ask = (res.ok && res.body && res.body.request) || null;
      state.askFor = id;
      if (!state.ask || state.ask.state !== 'waiting') state.askSure = false;
      // Drawn again only when the box changed, so a person who is typing is left alone.
      if (JSON.stringify([state.askFor, state.ask]) === before) return;
      capture();
      ctx.render();
    });
  }

  /** The box at the top of a newsletter a bot asked to send. Nothing in it sends without the second tap. */
  function askHtml() {
    var ask = state.ask;
    if (!ask || !state.draft || state.askFor !== state.draft.id) return '';
    var who = '<p><strong>A bot asks to send this newsletter.</strong> The key “' + esc(ask.bot) + '” asked on ' + esc(ask.asked) + '. Nothing has been sent.</p>';
    var note = state.askNote ? '<p class="nl-note" role="status">' + esc(state.askNote) + '</p>' : '';
    var no = '<button type="button" class="big" data-nl="bot-ask-no"' + (state.askBusy ? ' disabled' : '') + '>No, do not send</button>';
    if (ask.state !== 'waiting') {
      return '<div class="nl-confirm nl-bot-ask" id="nl-bot-ask">' + who + '<p>' + esc(ask.words) + '</p>' + no + note + '</div>';
    }
    var count = Number(ask.recipientCount) || 0;
    var many = count + (count === 1 ? ' address' : ' addresses');
    var held = Number(ask.heldCount) || 0;
    var body = '<p>It goes to ' + esc(many) + ((ask.schools || []).length ? ' at ' + esc(ask.schools.join(', ')) : '') + '.' +
      (held ? ' ' + esc(held) + (held === 1 ? ' is' : ' are') + ' held back, as with any newsletter.' : '') +
      (Number(ask.askedCount) !== count ? ' It was ' + esc(ask.askedCount) + ' when the bot asked.' : '') + '</p>' +
      '<p class="nl-meta">Read it below first. Your yes is for this newsletter exactly as it is. If you change anything, it cannot be approved: send it yourself with Send, or have the bot ask again.</p>';
    if (state.askSure) {
      return '<div class="nl-confirm nl-bot-ask" id="nl-bot-ask">' + who + body +
        '<p><strong>Send this newsletter to ' + esc(many) + ' now?</strong></p>' +
        '<button type="button" class="big primary" data-nl="bot-ask-yes"' + (state.askBusy ? ' disabled' : '') + '>' + (state.askBusy ? 'Sending…' : 'Yes, send to ' + esc(many)) + '</button> ' +
        '<button type="button" class="big" data-nl="bot-ask-back"' + (state.askBusy ? ' disabled' : '') + '>Not yet</button>' + note + '</div>';
    }
    return '<div class="nl-confirm nl-bot-ask" id="nl-bot-ask">' + who + body +
      '<button type="button" class="big primary" data-nl="bot-ask-approve"' + (count && !state.askBusy ? '' : ' disabled') + '>Approve and send</button> ' + no + note + '</div>';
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
      if (state.rich && img.addEventListener) img.addEventListener('load', placeFrame);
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
    var line = state.preheader;
    var sending = { subject: subject, html: html, brand: state.draft.brand, audience: audience || audienceFrom(ctx) };
    if (state.rich || state.hadLine) sending.preheader = line;
    state.saving += 1;
    var onWay = api(ctx, '/v1/newsletters/' + saved.id, {
      method: 'PATCH',
      body: sending,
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
        if (!state.dirty || (words() === html && state.subject === subject && state.preheader === line && same)) state.dirty = false;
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
    if (!selectionInEditor()) restoreRange();
    editor.focus();
    root.document.execCommand('insertHTML', false, html);
  }

  function selection() { return root.getSelection ? root.getSelection() : null; }

  function selectionInEditor() {
    var editor = byId('nl-editor');
    var sel = selection();
    return !!(editor && sel && sel.rangeCount && editor.contains && editor.contains(sel.anchorNode));
  }

  /** Where the cursor was in the newsletter. A link box, the font list and the file chooser take it away, so it is kept. */
  function keepRange() {
    var sel = selection();
    var editor = byId('nl-editor');
    if (!sel || !sel.rangeCount || !editor || !editor.contains) return;
    var range = sel.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) state.range = range.cloneRange();
  }

  function restoreRange() {
    var sel = selection();
    var editor = byId('nl-editor');
    if (!sel || !editor || !state.range || !editor.contains) return false;
    if (!editor.contains(state.range.commonAncestorContainer)) { state.range = null; return false; }
    editor.focus();
    sel.removeAllRanges();
    sel.addRange(state.range);
    return true;
  }

  /** The width a picture has now: the one written on it, else the one it is drawn at. */
  function widthOf(img) {
    var written = Number(img.getAttribute('width'));
    if (written > 0) return clampWidth(written);
    return clampWidth(img.getBoundingClientRect ? img.getBoundingClientRect().width : COLUMN);
  }

  function isFull(img) { return !!(img && img.style && img.style.width === '100%'); }

  function setImageWidth(img, width) {
    var w = clampWidth(width);
    img.setAttribute('width', String(w));
    img.removeAttribute('height');
    img.style.width = w + 'px';
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    tidyImage(img, w);
    return w;
  }

  /** A picture on a line of its own keeps its style in one fixed order, so the studio and a bot write the same words for it. */
  function tidyImage(img, width) {
    var holder = holderOf(img);
    if (!holder) return;
    var side = holder.getAttribute('align');
    img.setAttribute('style', imageStyle(width, side));
  }

  /** As wide as the email, whatever the screen: a banner. */
  function setImageFull(img) {
    img.setAttribute('width', String(COLUMN));
    img.removeAttribute('height');
    img.style.width = '100%';
    img.style.maxWidth = COLUMN + 'px';
    img.style.height = 'auto';
    tidyImage(img, 'full');
  }

  function isCentered(img) {
    return (img.style.marginLeft === 'auto' && img.style.marginRight === 'auto') || img.getAttribute('align') === 'center';
  }

  /** The line a picture stands on by itself, when the studio or a bot put it there. */
  function holderOf(img) {
    var holder = img.parentNode && img.parentNode.tagName === 'A' ? img.parentNode.parentNode : img.parentNode;
    return holder && holder.tagName === 'DIV' && holder.id !== 'nl-editor' && holder.getAttribute('align') && holder.querySelectorAll('img').length === 1 ? holder : null;
  }

  /** The blue frame with the four corners, laid over the picture that is chosen. It is not part of the newsletter. */
  function placeFrame() {
    var frame = byId('nl-resize');
    if (!frame) return;
    var wrap = byId('nl-editor-wrap');
    var img = selectedImage();
    if (!state.rich || state.locked || !img || !wrap) { frame.hidden = true; return; }
    var a = img.getBoundingClientRect();
    var b = wrap.getBoundingClientRect();
    frame.hidden = false;
    frame.style.left = (a.left - b.left) + 'px';
    frame.style.top = (a.top - b.top) + 'px';
    frame.style.width = a.width + 'px';
    frame.style.height = a.height + 'px';
    var size = byId('nl-size');
    if (size) size.textContent = isFull(img) ? 'Full width' : widthOf(img) + ' pixels wide';
    var box = byId('nl-img-width');
    if (box && root.document.activeElement !== box) box.value = String(widthOf(img));
  }

  function selectImage(img) {
    var editor = byId('nl-editor');
    state.image = img || null;
    if (editor) editor.querySelectorAll('img').forEach(function (node) { node.classList.toggle('nl-on', node === img); });
    var bar = byId('nl-image-bar');
    if (bar) bar.classList.toggle('on', !!img);
    placeFrame();
  }

  /** The paragraph, heading or list the cursor is in. Words typed straight into the box are made a paragraph first. */
  function blockOf(node, editor) {
    var at = node && node.nodeType === 1 ? node : node && node.parentNode;
    var found = null;
    while (at && at !== editor) {
      if (/^(P|H1|H2|H3|DIV|BLOCKQUOTE|LI|UL|OL)$/.test(at.tagName)) {
        if (!found) found = at;
        if (at.tagName === 'UL' || at.tagName === 'OL') found = at;
      }
      at = at.parentNode;
    }
    return found;
  }

  function fontKeyOf(value) {
    var words = String(value || '').replace(/["']/g, '').split(',').map(function (part) { return part.replace(/\s+/g, ' ').trim().toLowerCase(); }).join(',');
    for (var key in FONT_STACKS) {
      if (FONT_STACKS[key].split(',').map(function (part) { return part.trim().toLowerCase(); }).join(',') === words) return key;
    }
    return '';
  }

  function noEmptyStyle(node) {
    if (node.getAttribute && node.getAttribute('style') === '') node.removeAttribute('style');
  }

  /** The font for the words that are marked, or for the whole paragraph, heading or list when nothing is marked. */
  function applyFont(ctx, key) {
    var editor = byId('nl-editor');
    if (!editor || state.locked) return;
    if (!selectionInEditor()) restoreRange();
    var sel = selection();
    if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) return;
    var stack = FONT_STACKS[key] || '';
    remember(state.html);
    if (sel.isCollapsed) {
      var block = blockOf(sel.anchorNode, editor);
      if (!block) {
        root.document.execCommand('formatBlock', false, 'p');
        block = blockOf(selection().anchorNode, editor);
      }
      if (block) {
        if (stack) block.style.fontFamily = stack; else block.style.removeProperty('font-family');
        noEmptyStyle(block);
      }
    } else {
      // The browser marks the words with a name no font has. Each mark is then made a plain span with one of the listed fonts.
      root.document.execCommand('styleWithCSS', false, false);
      root.document.execCommand('fontName', false, 'nl-font-pick');
      editor.querySelectorAll('font[face="nl-font-pick"], span[style*="nl-font-pick"]').forEach(function (mark) {
        mark.querySelectorAll('span, font').forEach(function (inner) {
          if (inner.style) { inner.style.removeProperty('font-family'); noEmptyStyle(inner); }
          inner.removeAttribute('face');
        });
        var span = root.document.createElement('span');
        if (stack) span.style.fontFamily = stack;
        while (mark.firstChild) span.appendChild(mark.firstChild);
        if (stack) mark.parentNode.replaceChild(span, mark);
        else {
          while (span.firstChild) mark.parentNode.insertBefore(span.firstChild, mark);
          mark.parentNode.removeChild(mark);
        }
      });
    }
    capture();
    state.dirty = true;
    saveSoon(ctx);
  }

  /** The font list shows the font of the place the cursor is in. */
  function showFont() {
    var list = byId('nl-font');
    var editor = byId('nl-editor');
    var sel = selection();
    if (!list || !editor || !sel || !sel.rangeCount || !editor.contains(sel.anchorNode) || root.document.activeElement === list) return;
    var at = sel.anchorNode && sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode && sel.anchorNode.parentNode;
    var key = '';
    while (at && at !== editor && !key) {
      if (at.style && at.style.fontFamily) key = fontKeyOf(at.style.fontFamily);
      at = at.parentNode;
    }
    list.value = key;
  }

  /** A list that was just made gets the spacing mail programs draw well. A list that was already in the newsletter is left as it is. */
  function styleNewList() {
    var editor = byId('nl-editor');
    var sel = selection();
    if (!editor || !sel || !sel.rangeCount) return;
    var at = sel.anchorNode && sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode && sel.anchorNode.parentNode;
    while (at && at !== editor && at.tagName !== 'UL' && at.tagName !== 'OL') at = at.parentNode;
    if (!at || at === editor || at.getAttribute('style')) return;
    at.setAttribute('style', LIST_STYLE);
    // The browser leaves the new list inside the paragraph it was made from. A list cannot be inside a
    // paragraph, and the next time the page is drawn an empty line would appear above and below it.
    var holder = at.parentNode;
    if (holder && holder !== editor && holder.tagName === 'P' && !holder.getAttribute('style')) {
      var alone = true;
      for (var i = 0; i < holder.childNodes.length; i += 1) {
        var child = holder.childNodes[i];
        if (child !== at && !(child.nodeType === 3 && !child.data.trim()) && child.tagName !== 'BR') alone = false;
      }
      if (alone) holder.parentNode.replaceChild(at, holder);
    }
    styleItems();
  }

  /** Makes or takes away a list, and leaves the cursor where it was. The browser alone puts it at the start of the line. */
  function listCommand(cmd) {
    var editor = byId('nl-editor');
    var sel = selection();
    // The browser makes the line again, so the cursor is found by counting: so many letters from the top.
    var from = sel && sel.rangeCount && editor ? lettersBefore(editor, sel.anchorNode, sel.anchorOffset) : -1;
    var to = from >= 0 ? lettersBefore(editor, sel.focusNode, sel.focusOffset) : -1;
    root.document.execCommand(cmd, false, null);
    styleNewList();
    if (from < 0 || to < 0 || !sel.setBaseAndExtent) return;
    var a = spotAt(editor, from);
    var b = spotAt(editor, to);
    if (a && b) sel.setBaseAndExtent(a[0], a[1], b[0], b[1]);
  }

  /** How many letters stand before this place in the newsletter. -1 when the place is not in a piece of text. */
  function lettersBefore(editor, node, offset) {
    if (!node || node.nodeType !== 3 || !editor.contains(node)) return -1;
    var walk = root.document.createTreeWalker(editor, 4);
    var total = 0;
    for (var at = walk.nextNode(); at; at = walk.nextNode()) {
      if (at === node) return total + offset;
      total += at.data.length;
    }
    return -1;
  }

  function spotAt(editor, letters) {
    var walk = root.document.createTreeWalker(editor, 4);
    var left = letters;
    for (var at = walk.nextNode(); at; at = walk.nextNode()) {
      if (left <= at.data.length) return [at, left];
      left -= at.data.length;
    }
    return null;
  }

  /** Puts a picture on a line of its own, under the line the cursor is in, or at the end. Returns the picture. */
  function insertBlock(html) {
    var editor = byId('nl-editor');
    if (!editor) return null;
    if (!selectionInEditor()) restoreRange();
    var sel = selection();
    var at = sel && sel.rangeCount && editor.contains(sel.anchorNode) && sel.anchorNode !== editor ? sel.anchorNode : null;
    while (at && at.parentNode !== editor) at = at.parentNode;
    var maker = root.document.createElement('div');
    maker.innerHTML = html;
    var block = maker.firstChild;
    editor.insertBefore(block, at ? at.nextSibling : null);
    return block.querySelector('img');
  }

  /** A new line in a list of ours gets the same spacing as the lines before it. */
  function styleItems() {
    var editor = byId('nl-editor');
    if (!editor) return;
    editor.querySelectorAll('ul, ol').forEach(function (list) {
      if (String(list.getAttribute('style') || '').replace(/\s+/g, '').replace(/;$/, '').indexOf('margin:0016px24px;padding:0') !== 0) return;
      for (var i = 0; i < list.children.length; i += 1) {
        if (list.children[i].tagName === 'LI' && !list.children[i].getAttribute('style')) list.children[i].setAttribute('style', ITEM_STYLE);
      }
    });
  }

  function insertText(text) {
    var editor = byId('nl-editor');
    if (!editor) return;
    if (!selectionInEditor()) restoreRange();
    editor.focus();
    root.document.execCommand('insertText', false, text);
  }

  /** A question asked right under the editor. The page is not drawn again, so the marked words and the chosen picture stay. */
  function openDialog(ctx, dialog) {
    keepRange();
    state.dialog = dialog;
    var slot = byId('nl-dialog-slot');
    if (!slot) { ctx.render(); return; }
    slot.innerHTML = dialogHtml();
    var box = byId('nl-dialog-value');
    if (box && box.focus) box.focus();
  }

  function closeDialog(ctx) {
    state.dialog = null;
    var slot = byId('nl-dialog-slot');
    if (slot) slot.innerHTML = '';
    else ctx.render();
  }

  /** A banner goes to the very top. A banner that is already there is replaced. */
  function putBanner(ctx, id, src) {
    var editor = byId('nl-editor');
    if (!editor) return;
    remember(state.html);
    var first = editor.firstElementChild;
    var old = first && first.tagName === 'DIV' ? first.querySelector('img') : null;
    if (old && isFull(old) && first.querySelectorAll('img').length === 1) editor.removeChild(first);
    editor.insertAdjacentHTML('afterbegin', bannerHtml(id, src, ''));
    var img = editor.firstElementChild.querySelector('img');
    capture();
    saveSoon(ctx);
    hydrateImages();
    selectImage(img);
    openDialog(ctx, { kind: 'alt', label: 'Say what the banner shows, for people who cannot see pictures', value: '' });
  }

  function upload(ctx, file) {
    // The picture belongs to the newsletter that was open when it was dropped, pasted or chosen.
    var into = mark();
    // "Banner" was pressed before the picture was chosen: this picture is the banner.
    var asBanner = state.banner;
    state.banner = false;
    return root.CrmEmailPictures.prepare(file, 1600).then(function (blob) {
      return root.CrmEmailPictures.put('/v1/newsletters/images', blob);
    }).then(function (res) {
      if (!res.ok) throw new Error((res.body && res.body.error && res.body.error.message) || 'Upload failed.');
      if (!isOpen(into.id)) {
        // Another newsletter is open now. The picture is not put into it.
        tell(ctx, 'bad', into, 'The picture was not added, because another newsletter was opened. Open that newsletter and add it again.');
        return;
      }
      if (state.rich && asBanner) { putBanner(ctx, res.body.id, res.body.url); return; }
      if (state.rich) { remember(state.html); insertBlock(imageHtml(res.body.id, res.body.url, '', Math.min(480, clampWidth(res.body.width || 480)), 'center')); }
      else insertHtml('<img src="' + res.body.url + '" alt="" width="480" align="center" data-nl-image="' + res.body.id + '">');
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
        esc(row.subject || 'Untitled') + '<div class="nl-meta">' + esc(row.status) + (row.botPrepared ? ' · written by a bot' : '') + (row.botAsksToSend ? ' · a bot asks to send this' : '') + '</div></button>';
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
    var rich = state.rich;
    var fonts = FONT_NAMES.map(function (row) { return '<option value="' + row[0] + '">' + esc(row[1]) + '</option>'; }).join('');
    var emoji = EMOJI.map(function (one) { return '<button type="button" class="nl-tool" data-nl="emoji" data-e="' + one + '" aria-label="Add ' + one + '">' + one + '</button>'; }).join('');
    return '<section class="nl-studio' + (rich ? ' nl-rich' : '') + '">' +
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
        askHtml() +
        (state.locked ? '<p class="nl-meta">This newsletter is scheduled. Cancel the schedule to edit it, or change the time below.</p>' : '') +
        '<label class="nl-field">Subject<input id="nl-subject" maxlength="200" value="' + esc(state.subject || draft.subject) + '"' + (state.locked ? ' disabled' : '') + '></label>' +
        (rich || state.hadLine ? '<label class="nl-field">Preview line<input id="nl-preheader" maxlength="150" value="' + esc(state.preheader) + '"' + (state.locked ? ' disabled' : '') + '>' +
          '<span class="nl-meta">The gray words an inbox shows after the subject. Leave it empty to show the first words of the newsletter.</span></label>' : '') +
        '<div class="nl-toolbar">' +
        '<button type="button" class="nl-tool" data-nl="undo">Undo</button>' +
        '<button type="button" class="nl-tool" data-nl="redo">Redo</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h1">H1</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="formatBlock" data-val="h2">H2</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="bold">B</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="italic">I</button>' +
        (rich ? '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="underline" aria-label="Underline"><u>U</u></button>' : '') +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="insertUnorderedList">List</button>' +
        (rich ? '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="insertOrderedList">Numbered list</button>' +
          '<select id="nl-font" class="nl-tool nl-font" aria-label="Font"' + (state.locked ? ' disabled' : '') + '>' + fonts + '</select>' : '') +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyLeft">Left</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyCenter">Center</button>' +
        '<button type="button" class="nl-tool" data-nl="cmd" data-cmd="justifyRight">Right</button>' +
        '<button type="button" class="nl-tool" data-nl="link">Link</button>' +
        '<button type="button" class="nl-tool" data-nl="button">Button</button>' +
        '<button type="button" class="nl-tool" data-nl="first">{first}</button>' +
        '<button type="button" class="nl-tool" data-nl="pick-image">Image</button>' +
        (rich ? '<button type="button" class="nl-tool" data-nl="banner">Banner</button>' +
          '<button type="button" class="nl-tool" data-nl="emoji-toggle" aria-label="Emoji">😀</button>' : '') +
        '<button type="button" class="nl-tool" data-nl="source">' + (state.source ? 'Editor' : 'HTML') + '</button>' +
        '</div>' +
        (rich ? '<div class="nl-toolbar nl-emoji-row' + (state.emoji ? ' on' : '') + '" id="nl-emoji-row">' + emoji + '</div>' : '') +
        '<div class="nl-image-bar' + (state.image ? ' on' : '') + '" id="nl-image-bar">' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="240">Small</button>' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="480">Medium</button>' +
        '<button type="button" class="nl-tool" data-nl="img-w" data-w="600">Wide</button>' +
        (rich ? '<button type="button" class="nl-tool" data-nl="img-full">Full width</button>' +
          '<label class="nl-width">Width in pixels<input id="nl-img-width" type="number" min="' + IMAGE_MIN + '" max="' + COLUMN + '" step="10" inputmode="numeric"></label>' : '') +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="left">Left</button>' +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="center">Center</button>' +
        '<button type="button" class="nl-tool" data-nl="img-align" data-align="right">Right</button>' +
        '<button type="button" class="nl-tool" data-nl="img-alt">Alt text</button>' +
        '<button type="button" class="nl-tool" data-nl="img-link">Image link</button>' +
        (rich ? '<span class="nl-meta" id="nl-size" role="status"></span>' : '') +
        '</div>' +
        (state.source
          ? '<textarea id="nl-source" class="nl-editor">' + esc(state.sourceText || state.html) + '</textarea>'
          : (rich ? '<div class="nl-editor-wrap" id="nl-editor-wrap">' : '') +
            '<div id="nl-editor" class="nl-editor" contenteditable="' + (state.locked ? 'false' : 'true') + '">' + (state.html || draft.html || '') + '</div>' +
            (rich ? '<div class="nl-resize" id="nl-resize" hidden>' +
              ['nw', 'ne', 'sw', 'se'].map(function (corner) { return '<span class="nl-handle ' + corner + '" data-corner="' + corner + '"></span>'; }).join('') +
              '</div></div>' : '')) +
        '<div class="nl-drop" id="nl-drop">Drop or paste an image here. You can also choose one from this computer or phone.' +
        (rich ? ' Press a picture to choose it, then drag a corner to make it bigger or smaller.' : '') + '</div>' +
        '<input id="nl-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>' +
        '<p class="nl-meta" id="nl-save">' + esc(state.saveNote || 'Drafts save as you type.') + '</p>' +
        '<div id="nl-dialog-slot">' + dialogHtml() + '</div>' +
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
      editor.addEventListener('input', function () {
        state.dirty = true;
        if (state.rich) { styleItems(); placeFrame(); }
        saveSoon(ctx);
      });
      editor.addEventListener('click', function (event) {
        var img = event.target && event.target.closest ? event.target.closest('img') : null;
        state.image = img;
        editor.querySelectorAll('img').forEach(function (node) { node.classList.toggle('nl-on', node === img); });
        var bar = root.document.getElementById('nl-image-bar');
        if (bar) bar.classList.toggle('on', !!img);
        placeFrame();
      });
      if (state.rich) bindRich(ctx, editor);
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
    var line = root.document.getElementById('nl-preheader');
    if (line) line.addEventListener('input', function () { state.preheader = line.value; state.dirty = true; saveSoon(ctx); });
    // A question under the editor: Enter saves it, Escape closes it.
    var slot = root.document.getElementById('nl-dialog-slot');
    if (slot) slot.addEventListener('keydown', function (event) {
      if (!state.dialog || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      handle(ctx, { getAttribute: function (name) { return name === 'data-nl' ? (event.key === 'Enter' ? 'dialog-ok' : 'dialog-no') : null; } });
    });
    // A press on a tool does not take the cursor out of the newsletter, so the tool works on the words that are marked.
    root.document.querySelectorAll('.nl-studio .nl-toolbar, .nl-studio .nl-image-bar').forEach(function (bar) {
      bar.addEventListener('mousedown', function (event) {
        if (event.target && event.target.closest && event.target.closest('button')) event.preventDefault();
      });
    });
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

  /** The listeners of the new editor tools. Only while their switch is on. */
  function bindRich(ctx, editor) {
    live.ctx = ctx;
    editor.addEventListener('keydown', function (event) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || state.locked) return;
      var key = String(event.key || '').toLowerCase();
      var cmd = { b: 'bold', i: 'italic', u: 'underline' }[key];
      if (cmd) {
        event.preventDefault();
        remember(state.html);
        root.document.execCommand(cmd, false, null);
        capture();
        saveSoon(ctx);
      } else if (key === 'k') {
        event.preventDefault();
        openDialog(ctx, { kind: 'link', label: 'Link address, starting with https://', value: 'https://' });
      }
    });
    var font = byId('nl-font');
    if (font) font.addEventListener('change', function () { applyFont(ctx, font.value); });
    var box = byId('nl-img-width');
    if (box) box.addEventListener('change', function () {
      var img = selectedImage();
      if (!img || state.locked) return;
      remember(state.html);
      box.value = String(setImageWidth(img, box.value));
      capture();
      state.dirty = true;
      saveSoon(ctx);
      placeFrame();
    });
    var frame = byId('nl-resize');
    if (frame) {
      frame.addEventListener('pointerdown', function (event) {
        var handle = event.target && event.target.closest ? event.target.closest('.nl-handle') : null;
        var img = selectedImage();
        if (!handle || !img || state.locked) return;
        event.preventDefault();
        var at = img.getBoundingClientRect();
        remember(state.html);
        live.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, w: at.width, h: at.height, corner: handle.getAttribute('data-corner'), centered: isCentered(img) };
        if (handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
      });
      frame.addEventListener('pointermove', function (event) {
        var drag = live.drag;
        var img = selectedImage();
        if (!drag || drag.id !== event.pointerId || !img) return;
        event.preventDefault();
        setImageWidth(img, resizedWidth(drag.w, drag.h, event.clientX - drag.x, event.clientY - drag.y, drag.corner, drag.centered));
        placeFrame();
      });
      var done = function (event) {
        if (!live.drag || live.drag.id !== event.pointerId) return;
        live.drag = null;
        capture();
        state.dirty = true;
        saveSoon(ctx);
        placeFrame();
      };
      frame.addEventListener('pointerup', done);
      frame.addEventListener('pointercancel', done);
    }
    if (!live.watching && root.addEventListener) {
      live.watching = true;
      root.addEventListener('resize', placeFrame);
      root.document.addEventListener('selectionchange', function () {
        if (!state.rich) return;
        keepRange();
        showFont();
        // A picture marked with the keyboard (Shift and an arrow key) is chosen, the same as a picture that was pressed.
        var sel = selection();
        var box = byId('nl-editor');
        if (!sel || !sel.rangeCount || sel.isCollapsed || !box || !box.contains(sel.anchorNode)) return;
        var range = sel.getRangeAt(0);
        var held = range.cloneContents();
        var imgs = held.querySelectorAll('img');
        if (imgs.length !== 1 || String(held.textContent || '').trim()) return;
        var at = range.startContainer.nodeType === 1 ? range.startContainer.childNodes[range.startOffset] : null;
        var img = at && at.tagName === 'IMG' ? at : (at && at.querySelector ? at.querySelector('img') : null);
        if (img && img !== selectedImage()) selectImage(img);
      });
    }
    placeFrame();
  }

  function applyDialog() {
    var d = state.dialog;
    var value = String((root.document.getElementById('nl-dialog-value') || {}).value || '').trim();
    state.dialog = null;
    if (!d) return;
    if (d.kind === 'link' || d.kind === 'button') {
      if (/^https:\/\//i.test(value)) {
        if (d.kind === 'button') insertHtml('<a class="nl-btn" href="' + esc(value) + '">Read more</a>');
        else {
          if (!selectionInEditor()) restoreRange();
          var marked = selection();
          // With no words marked there is nothing to make a link of, so the address itself is written as the link.
          if (marked && marked.rangeCount && marked.isCollapsed) insertHtml('<a href="' + esc(value) + '">' + esc(value) + '</a>');
          else root.document.execCommand('createLink', false, value);
        }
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
      if (state.rich && !selectionInEditor()) restoreRange();
      if (state.rich && /^insert(Un)?[Oo]rderedList$/.test(el.getAttribute('data-cmd') || '')) listCommand(el.getAttribute('data-cmd'));
      else root.document.execCommand(el.getAttribute('data-cmd'), false, el.getAttribute('data-val') || null);
      capture();
      saveSoon(ctx);
      return true;
    }
    if (act === 'link' || act === 'button') { openDialog(ctx, { kind: act, label: 'Link address, starting with https://', value: 'https://' }); return true; }
    if (act === 'banner') { keepRange(); state.banner = true; root.document.getElementById('nl-file').click(); return true; }
    if (act === 'emoji-toggle') {
      state.emoji = !state.emoji;
      var row = byId('nl-emoji-row');
      if (row) row.classList.toggle('on', state.emoji);
      else ctx.render();
      return true;
    }
    if (act === 'emoji') { remember(state.html); insertText(el.getAttribute('data-e') || ''); capture(); state.dirty = true; saveSoon(ctx); return true; }
    if (act === 'img-full' && selectedImage()) {
      remember(state.html);
      setImageFull(selectedImage());
      capture();
      state.dirty = true;
      saveSoon(ctx);
      placeFrame();
      return true;
    }
    if (act === 'first') { insertHtml('{first}'); saveSoon(ctx); return true; }
    if (act === 'pick-image') { keepRange(); state.banner = false; root.document.getElementById('nl-file').click(); return true; }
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
      // The question goes away and the page stays as it is: the picture that was chosen is still chosen.
      if (kind !== 'template' && byId('nl-dialog-slot')) { closeDialog(ctx); placeFrame(); }
      else ctx.render();
      return true;
    }
    if (act === 'dialog-no') { closeDialog(ctx); return true; }
    if (act === 'img-w' && selectedImage()) {
      if (state.rich) { remember(state.html); setImageWidth(selectedImage(), el.getAttribute('data-w')); }
      else selectedImage().setAttribute('width', el.getAttribute('data-w'));
      capture();
      saveSoon(ctx);
      placeFrame();
      return true;
    }
    if (act === 'img-align' && selectedImage()) {
      var align = el.getAttribute('data-align');
      var img = selectedImage();
      var holder = state.rich ? holderOf(img) : null;
      // A picture on a line of its own: the line says where it stands, which Outlook reads.
      if (holder) { holder.setAttribute('align', align); holder.style.textAlign = align; }
      else img.setAttribute('align', align);
      img.style.display = 'block';
      img.style.marginLeft = align === 'right' || align === 'center' ? 'auto' : '0';
      img.style.marginRight = align === 'left' || align === 'center' ? 'auto' : '0';
      if (holder) tidyImage(img, isFull(img) ? 'full' : widthOf(img));
      capture();
      saveSoon(ctx);
      placeFrame();
      return true;
    }
    if (act === 'img-alt' && selectedImage()) { openDialog(ctx, { kind: 'alt', label: 'Alt text', value: selectedImage().getAttribute('alt') || '' }); return true; }
    if (act === 'img-link' && selectedImage()) { openDialog(ctx, { kind: 'img-link', label: 'Image link, starting with https://', value: 'https://' }); return true; }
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
    // A bot asked for this newsletter to be sent. The first tap only asks "are you sure" on the page.
    if (act === 'bot-ask-approve') {
      if (!state.ask || state.ask.state !== 'waiting') return true;
      // What was typed and not saved yet is saved first. If that changed the newsletter, the server says so
      // when the ask is read again, and there is nothing to approve.
      var approving = mark();
      state.askNote = '';
      return save(ctx).then(function () { return pullAsk(ctx); }).then(function () {
        if (!approving.stayed() || !state.ask || state.ask.state !== 'waiting') return;
        state.askSure = true;
        ctx.render();
      });
    }
    if (act === 'bot-ask-back') { state.askSure = false; ctx.render(); return true; }
    if (act === 'bot-ask-yes' || act === 'bot-ask-no') {
      var ask = state.ask;
      if (!ask || state.askBusy || (act === 'bot-ask-yes' && (ask.state !== 'waiting' || !state.askSure))) return true;
      var deciding = mark();
      var yes = act === 'bot-ask-yes';
      state.askBusy = true;
      state.askNote = '';
      ctx.render();
      return api(ctx, '/v1/newsletters/' + deciding.id + '/bot-send/' + (yes ? 'approve' : 'decline'), {
        method: 'POST',
        body: yes ? { confirm: true, requestId: ask.id, hash: ask.hash, recipientCount: ask.recipientCount } : { requestId: ask.id },
      }).then(function (res) {
        state.askBusy = false;
        if (res.ok) {
          if (deciding.stayed()) { state.ask = null; state.askSure = false; }
          tell(ctx, 'ok', deciding, !yes ? 'You said no. Nothing was sent.'
            : 'Approved. The newsletter is on its way to ' + (res.body.recipientCount || 0) + ' addresses.' + (res.body.remaining > 0 ? ' The first ones are sent and the rest go out over the next minutes.' : ''));
          return pull(ctx);
        }
        var why = (res.body && res.body.error && res.body.error.message) || (res.offline ? 'That did not go through. Check your connection and try again. Nothing was sent.' : 'That did not go through. Nothing was sent.');
        if (!deciding.stayed()) { tell(ctx, 'bad', deciding, why); return; }
        state.askSure = false;
        state.askNote = why;
        // The newsletter, the count, or the ask itself is not what was on screen. It is read again.
        return pullAsk(ctx).then(function () { state.askNote = why; ctx.render(); });
      }, function () {
        state.askBusy = false;
        state.askNote = 'That did not go through. Nothing was sent.';
        ctx.render();
      });
    }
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
      if (!state.templateName) { openDialog(ctx, { kind: 'template', label: 'Template name', value: '' }); return true; }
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
    /** The parts that are plain arithmetic and plain words, for the tests. */
    tools: { resizedWidth: resizedWidth, clampWidth: clampWidth, imageStyle: imageStyle, imageHtml: imageHtml, bannerHtml: bannerHtml, FONT_STACKS: FONT_STACKS, LIST_STYLE: LIST_STYLE, ITEM_STYLE: ITEM_STYLE, EMOJI: EMOJI },
  };
})(typeof window !== 'undefined' ? window : globalThis);
