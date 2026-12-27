/* A tap that was aimed at one child must not land on another. When a list is drawn again and its rows
 * are not where they were, a tap on one of those rows is ignored for a moment. The person sees the new
 * list and taps again. Rows that may not be mistaken carry data-steady="list|row".
 * The same for a button that took the place of another one in its row: the second half of a double tap on
 * Undo must not check the child in again. */
(function (root) {
  var LOOK = 400;   // about as long as a person needs to see that something moved
  var NEAR = 8;     // pixels. A finger that aimed at a button still hits it
  var moved = {};   // row -> when it was last somewhere else on the screen
  var fresh = {};   // row and button -> when that button came into the row
  var pressedAt = 0;
  var drawing = false;

  function places() {
    var found = { rows: {}, lists: {}, acts: {} };
    [].slice.call(root.document.querySelectorAll('[data-steady]')).forEach(function (el) {
      var key = el.getAttribute('data-steady');
      found.rows[key] = el.getBoundingClientRect().top;
      found.lists[key.slice(0, key.lastIndexOf('|'))] = true;
      [].slice.call(el.querySelectorAll('[data-act]')).forEach(function (button) { found.acts[nameOf(key, button)] = key; });
    });
    return found;
  }
  /** What a button does in its row. The words may change, like "Undoing…", and it is still the same button. */
  function nameOf(key, button) { return [key, button.getAttribute('data-act'), button.getAttribute('data-how') || '', button.getAttribute('data-came') || ''].join('|'); }

  /** Draws, and remembers which rows are somewhere else after it. */
  function around(draw) {
    if (drawing || !root.document) return draw();
    drawing = true;
    try {
      var was = places();
      draw();
      var is = places();
      var now = Date.now();
      moved = Object.keys(is.rows).reduce(function (keep, key) {
        var before = was.rows[key];
        // A row that was not there before is new under the finger, unless the whole list is.
        var other = before == null ? was.lists[key.slice(0, key.lastIndexOf('|'))] === true : Math.abs(before - is.rows[key]) > NEAR;
        if (other) keep[key] = now; else if (moved[key]) keep[key] = moved[key];
        return keep;
      }, {});
      fresh = Object.keys(is.acts).reduce(function (keep, name) {
        if (was.acts[name] == null && was.rows[is.acts[name]] != null) keep[name] = now; else if (fresh[name]) keep[name] = fresh[name];
        return keep;
      }, {});
    } finally { drawing = false; }
  }

  function jumped(target) {
    var row = target && target.closest && target.closest('[data-steady]');
    if (!row) return false;
    var key = row.getAttribute('data-steady');
    var button = target.closest('[data-act]');
    var now = Date.now();
    return [moved[key], button && row.contains(button) && fresh[nameOf(key, button)]].some(function (at) {
      // Also when the finger was already down while it changed.
      return !!at && (now - at < LOOK || (at > pressedAt && now - pressedAt < 3000));
    });
  }

  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('pointerdown', function () { pressedAt = Date.now(); }, true);
    root.document.addEventListener('click', function (event) {
      // The keyboard names the button it is on, so it has no detail and is never wrong.
      if (!event.detail || !jumped(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }

  root.CrmSteady = { around: around };
})(typeof window !== 'undefined' ? window : globalThis);
