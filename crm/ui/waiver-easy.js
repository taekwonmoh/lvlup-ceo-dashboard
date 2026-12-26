'use strict';

/**
 * One signing screen: draw with a finger or mouse, or type initials.
 * Initials alone are enough. Known names are already filled in.
 */
(function (root) {
  var points = [];
  var drawing = false;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function html(plan) {
    var waiver = plan.waiver || {};
    var students = plan.students || [];
    var names = students.map(function (row) { return row.firstName || row.name; }).filter(Boolean).join(', ');
    var photo = waiver.photoChoice
      ? '<fieldset class="easy-photo"><legend>Photos and video</legend>' +
        '<label class="checkline"><input type="radio" name="easy-photo" value="ok"' + (plan.photoOptOut ? '' : ' checked') + '> Photos and video are OK</label>' +
        '<label class="checkline"><input type="radio" name="easy-photo" value="out"' + (plan.photoOptOut ? ' checked' : '') + '> Please do not use photos or video</label></fieldset>'
      : '';
    return '<section class="easy-sign" data-easy-sign="true">' +
      '<p class="easy-kicker">' + esc(waiver.school || '') + '</p>' +
      '<h1>Sign the waiver</h1>' +
      '<p class="lede">' + (names ? esc(names) + ' · ' : '') + 'Sign once. A later visit will not ask again.</p>' +
      (plan.signerName ? '<p class="easy-signer">Signing as ' + esc(plan.signerName) + '</p>' : '') +
      '<article class="card easy-words">' + (waiver.bodyHtml || '') +
        (waiver.sections || []).map(function (row) { return '<h2>' + esc(row.title) + '</h2>' + (row.bodyHtml || ''); }).join('') +
      '</article>' +
      photo +
      '<div class="easy-choice">' +
        '<button type="button" class="chip' + (plan.method === 'initials' ? '' : ' on') + '" data-act="easy-method" data-id="drawn">Draw</button>' +
        '<button type="button" class="chip' + (plan.method === 'initials' ? ' on' : '') + '" data-act="easy-method" data-id="initials">Type initials</button>' +
      '</div>' +
      (plan.method === 'initials'
        ? '<label>Initials<input id="easy-initials" maxlength="4" autocapitalize="characters" autocomplete="off" value="' + esc(plan.initials || '') + '"></label>'
        : '<canvas class="sign-pad easy-pad" data-easy-pad="true" aria-label="Draw a signature"></canvas><button type="button" class="textbtn" data-act="easy-clear">Clear</button>') +
      '<p class="quiet">' + esc(waiver.consent || '') + '</p>' +
      '<button type="button" class="big primary" data-act="easy-submit"' + (plan.busy ? ' disabled' : '') + '>' + (plan.busy ? 'Saving…' : (plan.submitLabel || 'Sign')) + '</button>' +
      '</section>';
  }

  function mount(scope) {
    var canvas = (scope || document).querySelector('canvas[data-easy-pad]');
    if (!canvas || canvas.dataset.ready) return;
    canvas.dataset.ready = '1';
    var ctx = canvas.getContext('2d');
    function size() {
      var rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(280, Math.round(rect.width));
      canvas.height = Math.max(140, Math.round(rect.height));
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      redraw();
    }
    function pos(event) {
      var rect = canvas.getBoundingClientRect();
      var src = event.touches ? event.touches[0] : event;
      return [Math.round(src.clientX - rect.left), Math.round(src.clientY - rect.top)];
    }
    function redraw() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (points.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      for (var i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
      ctx.stroke();
    }
    function start(event) { drawing = true; points.push(pos(event)); event.preventDefault(); }
    function move(event) { if (!drawing) return; points.push(pos(event)); redraw(); event.preventDefault(); }
    function end() { drawing = false; }
    canvas.addEventListener('pointerdown', start);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointerleave', end);
    size();
  }

  function read(scope) {
    var rootEl = scope || document;
    var initials = rootEl.querySelector('#easy-initials');
    var photo = rootEl.querySelector('input[name="easy-photo"]:checked');
    return {
      method: initials ? 'initials' : 'drawn',
      initials: initials ? initials.value : '',
      points: points.slice(),
      photoOptOut: photo ? photo.value === 'out' : false,
    };
  }

  function clear() { points = []; }

  root.CrmWaiverEasy = { html: html, mount: mount, read: read, clear: clear };
})(typeof globalThis !== 'undefined' ? globalThis : this);
