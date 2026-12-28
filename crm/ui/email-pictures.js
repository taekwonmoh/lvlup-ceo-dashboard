/* Pictures inside the emails staff write. Hidden while the email_pictures switch is off.
 *
 * A composer opts in with one attribute on its message box: <textarea data-pictures="<draft>">. The
 * value names the message being written. A new one means a new message, and a picture still on its way
 * for the old one is not put in it. After every draw, mount() lays a box with real pictures over it. The textarea stays in the page and keeps the
 * words, with each picture as [picture:<id>:<width>:<description>], so everything that reads or
 * writes its value works as before. See docs/crm/EMAIL-PICTURES.md. */
(function (root) {
  var MARK = /\[picture:([0-9a-f-]{36}):(\d{2,3}):([^[\]\n]{0,120})\]/gi;
  var PATH = '/v1/messages/pictures';
  var MOST = 6;
  var SIZES = [[200, 'Small'], [360, 'Medium'], [600, 'Wide']];
  var HEIC = 'This is an iPhone HEIC picture, and this browser cannot open it. Add it from the iPhone, or save it as a JPEG first.';
  var urls = {};
  var boxes = {}; // by textarea id: { draft, from, to, pick, note, busy, spots }
  var typing = '';

  function doc() { return root.document; }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function on() { return !!(root.CrmTools && root.CrmTools.flag('email_pictures')); }
  function has(text) { return String(text || '').search(MARK) >= 0; }
  function count(text) { return (String(text || '').match(MARK) || []).length; }
  function st(id) { return boxes[id] || (boxes[id] = fresh('')); }
  function fresh(draft) { return { draft: draft, from: null, to: null, pick: -1, note: '', busy: 0, text: null, spots: [] }; }

  /* ---- the picture files ---- */

  function auth() {
    var ui = root.CrmUi;
    var bearer = ui && (ui.firebaseIdToken && ui.firebaseIdToken() || ui.token && ui.token());
    return { base: ui && ui.liveApi ? ui.liveApi() : '', headers: bearer ? { authorization: 'Bearer ' + bearer } : {} };
  }

  /** Sends the bytes of one picture. Never rejects: an answer that did not come in a minute is { offline: true }. */
  function put(path, blob) {
    var to = auth(), stop = root.AbortController ? new root.AbortController() : null;
    var clock = stop && setTimeout(function () { stop.abort(); }, 60000);
    to.headers['content-type'] = blob.type;
    return fetch(to.base + path, { method: 'PUT', headers: to.headers, body: blob, signal: stop ? stop.signal : undefined }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) { return { ok: res.ok, status: res.status, body: body }; });
    }).catch(function () { return { ok: false, offline: true, body: null }; }).then(function (out) { clearTimeout(clock); return out; });
  }

  /** A picture the CRM only gives to somebody who is signed in, as an address an <img> can use. */
  function get(path) {
    var from = auth();
    return fetch(from.base + path, { headers: from.headers }).then(function (res) { return res.ok ? res.blob() : null; })
      .then(function (blob) { return blob ? URL.createObjectURL(blob) : ''; }).catch(function () { return ''; });
  }

  /** Upright and no longer than `edge`. Drawing it again also leaves out where it was taken. Always answers, whatever the file is. */
  function prepare(file, edge) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var url = URL.createObjectURL(file);
      function no(words) { clearTimeout(clock); URL.revokeObjectURL(url); reject(new Error(words)); }
      function unusable() { no(/hei[cf]/i.test((file.type || '') + ' ' + (file.name || '')) ? HEIC : 'That file is not a picture we can use. Use a JPEG, PNG, or WebP.'); }
      var clock = setTimeout(unusable, 30000);
      function draw() {
        // An SVG can have no size of its own.
        if (!img.naturalWidth || !img.naturalHeight) { unusable(); return; }
        var scale = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = doc().createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        var pen = canvas.getContext('2d');
        pen.drawImage(img, 0, 0, canvas.width, canvas.height);
        function done(blob) { clearTimeout(clock); URL.revokeObjectURL(url); resolve(blob); }
        function photo() {
          pen.globalCompositeOperation = 'destination-over'; // white behind a see-through picture
          pen.fillStyle = '#ffffff';
          pen.fillRect(0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) { if (blob) done(blob); else no('That picture could not be opened.'); }, 'image/jpeg', 0.85);
        }
        // A logo or a flyer stays a sharp PNG while it is small. A photo becomes a JPEG.
        if (!/png|webp|gif|svg/.test(file.type || '')) { photo(); return; }
        canvas.toBlob(function (blob) { if (blob && blob.size <= 700 * 1024) done(blob); else photo(); }, 'image/png');
      }
      img.onerror = unusable;
      // The browser refuses to give back some drawings (an SVG with a web page inside). That is an error thrown here.
      img.onload = function () { try { draw(); } catch (err) { unusable(); } };
      img.src = url;
    });
  }

  /** Fills in every picture on the page that has none yet. */
  function fill() {
    [].forEach.call(doc().querySelectorAll('img[data-ep]:not([src])'), function (img) {
      var id = img.getAttribute('data-ep'), message = img.getAttribute('data-ep-in');
      if (urls[id]) { img.src = urls[id]; return; }
      if (img.getAttribute('data-asked')) return;
      img.setAttribute('data-asked', '1');
      get(PATH + '/' + id + (message ? '?in=' + encodeURIComponent(message) : '')).then(function (url) {
        if (!url) { img.classList.add('ep-gone'); return; }
        urls[id] = url;
        fill();
      });
    });
  }

  /** Words with their pictures, safe to put in the page. With no picture it is the escaped words. `message` is the sent message they are in. */
  function html(text, message) {
    var out = '', at = 0;
    text = String(text == null ? '' : text);
    text.replace(MARK, function (all, id, width, alt, index) {
      out += esc(text.slice(at, index)) + '<img class="ep-shown" data-ep="' + esc(id.toLowerCase()) + '"' + (message ? ' data-ep-in="' + esc(message) + '"' : '') +
        ' alt="' + esc(alt || 'Picture') + '" width="' + Number(width) + '"' + (urls[id.toLowerCase()] ? ' src="' + esc(urls[id.toLowerCase()]) + '"' : '') + '>';
      at = index + all.length;
      return all;
    });
    return out + esc(text.slice(at));
  }

  /* ---- texts have no pictures ---- */

  /** The words for a composer that can switch between Text and Email. Its pictures wait here while Text is on, and come back where they were, or at the end if the words changed. */
  function forChannel(store, key, isText) {
    var held = store.epHeld = store.epHeld || {};
    var text = store[key] || '';
    if (isText && has(text)) {
      var plain = text.replace(MARK, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      held[key] = { full: text, plain: plain, marks: text.match(MARK) };
      store[key] = plain;
    } else if (!isText && held[key]) {
      store[key] = held[key].plain === text ? held[key].full : (text ? text + '\n' : '') + held[key].marks.join('\n') + '\n';
      delete held[key];
    } else if (isText && held[key] && held[key].plain && !text) delete held[key];
    return store[key] || '';
  }
  function leftOut(store, key) {
    var held = (store.epHeld || {})[key];
    return held ? '<p class="compose-warn" role="status">Texts cannot have pictures. ' + (held.marks.length === 1 ? 'Your picture is' : 'Your ' + held.marks.length + ' pictures are') + ' left out. Switch to Email to send ' + (held.marks.length === 1 ? 'it' : 'them') + '.</p>' : '';
  }

  /* ---- the box ---- */

  /** What the box says, as text with marks. */
  function read(node) {
    var out = '';
    [].forEach.call(node.childNodes, function (kid) {
      if (kid.nodeType === 3) { out += kid.data.replace(/\u00a0/g, ' '); return; }
      if (kid.nodeType !== 1 && kid.nodeType !== 11) return;
      if (kid.classList && kid.classList.contains('ep-pic')) { out += markOf(kid); return; }
      if (kid.tagName === 'BR') { out += '\n'; return; }
      var block = /^(DIV|P)$/.test(kid.tagName), inside = read(kid);
      if (block && out && !/\n$/.test(out)) out += '\n';
      out += inside + (block && kid.nextSibling && !/\n$/.test(inside) ? '\n' : '');
    });
    return out;
  }
  /** A line break at the very end is only there so the cursor can stand on it. */
  function words(box) { var out = read(box); return box.lastChild && box.lastChild.tagName === 'BR' ? out.slice(0, -1) : out; }
  function markOf(pic) { return '[picture:' + pic.getAttribute('data-id') + ':' + pic.getAttribute('data-width') + ':' + pic.getAttribute('data-alt') + ']'; }

  function paint(box, text) {
    var out = '', at = 0, n = 0;
    function plain(part) { return esc(part).replace(/\n/g, '<br>'); }
    text.replace(MARK, function (all, id, width, alt, index) {
      var url = urls[id.toLowerCase()];
      out += plain(text.slice(at, index)) + '<span class="ep-pic" contenteditable="false" role="button" tabindex="0" aria-label="Picture' + (alt ? ', ' + esc(alt) : '') + '. Press to change it." data-n="' + (n++) + '" data-id="' + esc(id.toLowerCase()) + '" data-width="' + Number(width) + '" data-alt="' + esc(alt) + '" style="width:' + Number(width) + 'px">' +
        '<img draggable="false" alt="" data-ep="' + esc(id.toLowerCase()) + '"' + (url ? ' src="' + esc(url) + '"' : '') + '></span>';
      at = index + all.length;
      return all;
    });
    out += plain(text.slice(at));
    box.innerHTML = out + (/\n$/.test(text) || /\]$/.test(text) && /<\/span>$/.test(out) ? '<br>' : '');
    box.classList.toggle('ep-empty', !text);
    fill();
  }

  function spot(box, end) {
    var sel = doc().getSelection && doc().getSelection();
    if (!sel || !sel.rangeCount || !box.contains(sel.getRangeAt(0).startContainer)) return null;
    var from = sel.getRangeAt(0), range = doc().createRange();
    range.selectNodeContents(box);
    range.setEnd(end ? from.endContainer : from.startContainer, end ? from.endOffset : from.startOffset);
    return read(range.cloneContents()).length;
  }
  function place(box, at) {
    var range = doc().createRange(), left = Math.max(0, at);
    range.selectNodeContents(box);
    range.collapse(false);
    for (var i = 0; i < box.childNodes.length; i += 1) {
      var kid = box.childNodes[i];
      var size = kid.nodeType === 3 ? kid.data.length : kid.tagName === 'BR' ? 1 : kid.classList.contains('ep-pic') ? markOf(kid).length : read(kid).length;
      if (left < size || (left === size && kid.nodeType === 3)) {
        if (kid.nodeType === 3) range.setStart(kid, left); else range.setStart(box, i);
        range.collapse(true);
        break;
      }
      left -= size;
    }
    var sel = doc().getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  var VALUE = root.HTMLTextAreaElement && Object.getOwnPropertyDescriptor(root.HTMLTextAreaElement.prototype, 'value');

  var GONE = 'You left the message before its picture was ready, so the picture was not added. Add it again.';

  function build(area) {
    var id = area.id, draft = area.getAttribute('data-pictures') || '';
    // Another message in the same box starts clean. What was on its way for the old one sees that and stops.
    if (st(id).draft !== draft) { boxes[id] = fresh(draft); if (typing === id) typing = ''; }
    var mine = st(id);
    moved(area.value);
    var label = area.closest('label');
    var wrap = doc().createElement('div');
    wrap.className = 'ep';
    wrap.setAttribute('data-ep-for', id);
    wrap.innerHTML = '<div class="ep-box" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message" data-hint="' + esc(area.placeholder || '') + '"></div>' +
      '<div class="ep-row"><label class="ep-add"><input type="file" accept="image/*" multiple><span>Add picture</span></label><span class="ep-note" role="status"></span></div>' +
      '<div class="ep-bar" hidden></div>';
    area.hidden = true;
    area.setAttribute('data-ep-on', '1');
    (label || area).insertAdjacentElement('afterend', wrap);
    var box = wrap.firstChild, bar = wrap.lastChild, file = wrap.querySelector('input[type="file"]');

    /** Pictures on their way go where they were added, so their places move with the words around them. */
    function moved(text) {
      var old = mine.text;
      mine.text = text;
      if (old == null || old === text || !mine.spots.length) return;
      var most = Math.min(old.length, text.length), from = 0, same = 0;
      while (from < most && old[from] === text[from]) from += 1;
      while (same < most - from && old[old.length - 1 - same] === text[text.length - 1 - same]) same += 1;
      mine.spots.forEach(function (one) {
        if (one.at <= from) return;
        one.at = one.at >= old.length - same ? one.at + text.length - old.length : from;
      });
    }
    function set(text) { VALUE.set.call(area, text); moved(area.value); }
    function told() { area.dispatchEvent(new Event('input', { bubbles: true })); }
    function noteSpot() {
      var from = spot(box);
      if (from == null) return;
      mine.from = Math.min(from, area.value.length); mine.to = Math.min(spot(box, true), area.value.length);
      if (root.CrmMessageCompose) root.CrmMessageCompose.remember(area);
    }
    function pick(n) { mine.pick = n; drawBar(); }
    function pics() { return box.querySelectorAll('.ep-pic'); }
    function say(note, bad) { mine.note = note; mine.bad = !!bad; drawNote(); }
    function drawNote() { var el = wrap.querySelector('.ep-note'); el.textContent = mine.busy ? 'Adding the picture…' : mine.note; el.classList.toggle('bad', !!mine.bad && !mine.busy); }
    /** Words changed in the box itself. */
    function typed() {
      set(words(box));
      box.classList.toggle('ep-empty', !area.value);
      [].forEach.call(pics(), function (pic, n) { pic.setAttribute('data-n', n); });
      if (mine.pick >= pics().length) mine.pick = -1;
      noteSpot();
      drawBar();
      told();
    }
    function ring() { var on = pics()[mine.pick]; [].forEach.call(pics(), function (pic) { pic.classList.toggle('on', pic === on); }); return on; }
    function drawBar() {
      var on = ring();
      bar.hidden = !on;
      if (!on) { bar.innerHTML = ''; return; }
      var width = Number(on.getAttribute('data-width'));
      bar.innerHTML = '<label>What is in the picture?<input type="text" maxlength="120" value="' + esc(on.getAttribute('data-alt')) + '" placeholder="Students bowing at the belt test"></label>' +
        '<div class="ep-sizes" role="group" aria-label="Size">' + SIZES.map(function (row) {
          return '<button type="button" class="chip' + (width === row[0] ? ' on' : '') + '" aria-pressed="' + (width === row[0]) + '" data-ep-size="' + row[0] + '">' + row[1] + '</button>';
        }).join('') + '</div><div class="ep-ends"><button type="button" class="textbtn" data-ep-do="remove">Remove picture</button><button type="button" class="textbtn" data-ep-do="done">Done</button></div>';
    }
    /** Drawing the words again takes the cursor out of them. Put it back, or the next words land at the top. */
    function stand() { if (doc().activeElement === box) place(box, mine.from == null ? area.value.length : mine.from); }
    mine.insert = function (text) {
      var at = Math.min(mine.from == null ? area.value.length : mine.from, area.value.length), to = Math.max(at, Math.min(mine.to == null ? at : mine.to, area.value.length));
      set(area.value.slice(0, at) + text + area.value.slice(to));
      paint(box, area.value);
      mine.from = mine.to = at + text.length;
      stand();
      told();
    };
    /** A picture that was on its way. It goes to its own place, and whoever is writing keeps theirs. */
    mine.land = function (one, picture) {
      var at = Math.min(one.at, area.value.length), before = area.value.slice(0, at);
      var mark = (before && !/\n$/.test(before) ? '\n' : '') + '[picture:' + picture + ':360:]\n';
      var describing = bar.contains(doc().activeElement), n = count(before);
      set(before + mark + area.value.slice(at));
      one.at = at + mark.length;
      if (mine.from == null || mine.from >= at) mine.from = (mine.from == null ? at : mine.from) + mark.length;
      mine.to = mine.from;
      paint(box, area.value);
      stand();
      // Somebody describing another picture keeps the box they are typing in.
      if (!describing) pick(n);
      else { if (n <= mine.pick) mine.pick += 1; ring(); }
      told();
    };
    mine.say = say;
    mine.drawNote = drawNote;
    mine.area = area;

    Object.defineProperty(area, 'value', { configurable: true, get: function () { return VALUE.get.call(area); }, set: function (text) { set(text); paint(box, area.value); mine.pick = -1; drawBar(); } });
    Object.defineProperty(area, 'selectionStart', { configurable: true, get: function () { var at = spot(box); return at == null ? (mine.from == null ? area.value.length : mine.from) : at; } });
    Object.defineProperty(area, 'selectionEnd', { configurable: true, get: function () { var at = spot(box, true); return at == null ? (mine.to == null ? area.value.length : mine.to) : at; } });
    area.setSelectionRange = function (from) { place(box, from); noteSpot(); };
    area.focus = function (how) { box.focus(how); };

    /** Words from outside come in as words only. */
    function pour(text) {
      if (has(text)) mine.insert(text);
      else { doc().execCommand('insertHTML', false, esc(text.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>')); }
    }
    /** Backspace right after a picture takes it out. Chrome does nothing there by itself. */
    function dropPicture(event) {
      var sel = doc().getSelection(), at = sel && sel.rangeCount && sel.isCollapsed ? sel.getRangeAt(0) : null;
      var pic = !at ? null : at.startContainer === box ? box.childNodes[at.startOffset - 1] : at.startOffset === 0 && at.startContainer.parentNode === box ? at.startContainer.previousSibling : null;
      if (!pic || !pic.classList || !pic.classList.contains('ep-pic')) return;
      event.preventDefault();
      var from = spot(box) - markOf(pic).length;
      box.removeChild(pic);
      place(box, from);
      typed();
    }
    box.addEventListener('beforeinput', function (event) {
      if (event.inputType === 'deleteContentBackward') { dropPicture(event); return; }
      if (event.inputType === 'insertParagraph') { event.preventDefault(); doc().execCommand('insertLineBreak'); }
      else if (/^format/.test(event.inputType)) event.preventDefault();
    });
    box.addEventListener('input', function (event) { event.stopPropagation(); typed(); });
    box.addEventListener('focus', function () { typing = id; noteSpot(); });
    // A redraw takes the box out of the page. That is not somebody leaving it, and Chrome says so a moment too early.
    box.addEventListener('blur', function () { setTimeout(function () { if (box.isConnected && doc().activeElement !== box && typing === id) typing = ''; }, 0); });
    ['keyup', 'mouseup', 'touchend'].forEach(function (kind) { box.addEventListener(kind, noteSpot); });
    box.addEventListener('click', function (event) {
      var pic = event.target.closest('.ep-pic');
      event.preventDefault();
      pick(pic ? Number(pic.getAttribute('data-n')) : -1);
    });
    box.addEventListener('keydown', function (event) {
      var pic = event.target.closest && event.target.closest('.ep-pic');
      if (!pic && event.key === 'Backspace') { dropPicture(event); return; }
      if (!pic || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      pick(Number(pic.getAttribute('data-n')));
      bar.querySelector('input').focus();
    });
    ['copy', 'cut'].forEach(function (kind) {
      box.addEventListener(kind, function (event) {
        var sel = doc().getSelection();
        if (!sel.rangeCount || sel.isCollapsed || !event.clipboardData) return;
        var text = read(sel.getRangeAt(0).cloneContents());
        event.preventDefault();
        event.clipboardData.setData('text/plain', text.replace(MARK, ''));
        event.clipboardData.setData('text/x-crm-email', text);
        if (kind === 'cut') doc().execCommand('delete');
      });
    });
    box.addEventListener('paste', function (event) {
      var from = event.clipboardData;
      if (!from) return;
      event.preventDefault();
      noteSpot();
      var text = from.getData('text/x-crm-email') || from.getData('text/plain'), files = [].slice.call(from.files || []);
      // Words copied from Word come with a picture of themselves, so words go first. A file copied in Finder comes with its name.
      if (text && !(files.length && onlyNames(text, files))) { pour(text); return; }
      if (!files.length) return;
      if (!doc().getSelection().isCollapsed) { doc().execCommand('delete'); noteSpot(); }
      add(id, files);
    });
    wrap.addEventListener('dragover', function (event) { event.preventDefault(); wrap.classList.add('over'); });
    wrap.addEventListener('dragleave', function () { wrap.classList.remove('over'); });
    wrap.addEventListener('drop', function (event) {
      var from = event.dataTransfer;
      event.preventDefault();
      wrap.classList.remove('over');
      var at = doc().caretRangeFromPoint && doc().caretRangeFromPoint(event.clientX, event.clientY);
      box.focus();
      if (at && box.contains(at.startContainer)) { var sel = doc().getSelection(); sel.removeAllRanges(); sel.addRange(at); }
      noteSpot();
      if (from.files && from.files.length) add(id, from.files);
      else if (from.getData('text/plain')) pour(from.getData('text/plain'));
    });
    if (label) label.addEventListener('click', function () { box.focus(); });
    file.addEventListener('change', function (event) { event.stopPropagation(); add(id, file.files); file.value = ''; });
    bar.addEventListener('input', function (event) {
      event.stopPropagation();
      var pic = pics()[mine.pick];
      if (!pic) return;
      pic.setAttribute('data-alt', event.target.value.replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' '));
      set(words(box));
      told();
    });
    bar.addEventListener('click', function (event) {
      var button = event.target.closest('button'), pic = pics()[mine.pick];
      if (!button || !pic) return;
      event.stopPropagation();
      var size = button.getAttribute('data-ep-size');
      if (size) { pic.setAttribute('data-width', size); pic.style.width = size + 'px'; }
      else {
        if (button.getAttribute('data-ep-do') === 'remove') pic.parentNode.removeChild(pic);
        mine.pick = -1;
      }
      typed();
    });

    paint(box, area.value);
    drawBar();
    drawNote();
    if (typing === id && (!doc().activeElement || doc().activeElement === doc().body)) {
      var back = mine.to == null ? area.value.length : mine.to; // getting the focus moves it to the top first
      box.focus({ preventScroll: true });
      place(box, back);
      noteSpot();
    }
  }

  /** Whether pasted words are only the names of the pasted files. */
  function onlyNames(text, files) {
    function name(raw) { return raw.trim().replace(/^.*[/\\]/, '').normalize('NFC').toLowerCase(); }
    var lines = text.split(/\r?\n|\r/).map(name).filter(Boolean), names = [];
    files.forEach(function (one) { var full = name(one.name || ''); names.push(full, full.replace(/\.[^.]+$/, '')); });
    return lines.length <= files.length && lines.every(function (line) { return names.indexOf(line) >= 0 || /^[^<>:]{1,200}\.(jpe?g|png|webp|gif|hei[cf]|tiff?|bmp|svg)$/.test(line); });
  }

  /** Adds picture files to the message box with this id, where the cursor was. One after the other, so they keep their order. */
  function add(id, files) {
    var mine = st(id), list = [].slice.call(files || []);
    var one = { at: mine.from == null ? mine.area.value.length : mine.from };
    mine.spots.push(one);
    /** The box of this message is not on the page anymore, or it is now for another message. */
    function gone() { return boxes[id] !== mine || !mine.area.isConnected; }
    function next() {
      var file = list.shift();
      if (!file || gone()) return Promise.resolve();
      if (count(mine.area.value) >= MOST) { mine.say('An email can have ' + MOST + ' pictures. Take one out to add another.', true); return Promise.resolve(); }
      if (/gif/i.test(file.type)) { mine.say('Moving pictures (GIF) do not work here. Use a JPEG, PNG, or WebP.', true); return next(); }
      mine.busy += 1;
      mine.bad = false;
      mine.drawNote();
      return prepare(file, 1200).then(function (blob) {
        return put(PATH, blob).then(function (res) {
          if (!res.ok) throw new Error(res.offline ? 'The CRM did not answer. The picture was not added. Try again.' : (res.body && res.body.error && res.body.error.message) || 'The picture was not added. Try again.');
          urls[res.body.id] = URL.createObjectURL(blob);
          return res.body.id;
        });
      }).then(function (picture) {
        mine.busy -= 1;
        // The same message may have been drawn again meanwhile. `mine` points at the box that is there now.
        if (gone()) { boxes[id].say(GONE, true); return; }
        mine.land(one, picture);
        mine.say('');
      }, function (err) {
        mine.busy -= 1;
        if (!gone()) mine.say(err.message, true);
      }).then(next);
    }
    return next().then(function () { mine.spots.splice(mine.spots.indexOf(one), 1); });
  }

  /** Whether a picture is still on its way, so nobody sends the email without it. */
  function busy() { return Object.keys(boxes).some(function (id) { return boxes[id].busy > 0 && boxes[id].area && boxes[id].area.isConnected; }); }
  var WAIT = 'Wait a moment. A picture is still being added.';

  /** After every draw. */
  function mount() {
    if (!doc() || !doc().querySelectorAll) return;
    if (typing && !doc().getElementById(typing)) typing = ''; // that page is gone
    if (on() && VALUE) [].forEach.call(doc().querySelectorAll('textarea[data-pictures]:not([data-ep-on])'), build);
    fill();
  }

  root.CrmEmailPictures = {
    mount: mount, html: html, has: has, busy: busy, WAIT: WAIT, forChannel: forChannel, leftOut: leftOut, add: add,
    prepare: prepare, put: put, get: get,
  };
})(typeof window !== 'undefined' ? window : globalThis);
