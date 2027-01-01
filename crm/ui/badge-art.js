/* The pictures of the LVLUP badges, drawn here as SVG. No image files and nothing copied from anywhere.
 * A badge is drawn from its key. The names, the words and who has what come from the API (src/achievements.ts).
 * The families' app has the same pictures (lvlupma-website members/crm-preview/portal-badge-art.js): the block
 * between the two marks is the same text in both places, and a test in each place checks it against the same
 * fingerprint. Change both together.
 *
 * window.CrmBadgeArt: svg(key, size), keys. */
(function (root) {
  'use strict';

/* BADGE-ART-CORE-START (the same text is in lvlupma-website members/crm-preview/portal-badge-art.js and lvlup-ceo-dashboard crm/ui/badge-art.js) */
var BADGE_ART_TONES = {
  sky: ['#1d4ed8', '#3b82f6', '#dbeafe', '#ffffff'],
  bronze: ['#9a5b2b', '#cd8a52', '#f6dcc3', '#ffffff'],
  silver: ['#64748b', '#a8b4c4', '#eef2f7', '#ffffff'],
  gold: ['#b7791f', '#f2b632', '#fff3c4', '#ffffff'],
  royal: ['#172554', '#1d4ed8', '#fde68a', '#ffffff'],
  navy: ['#0b1220', '#1e3a8a', '#fbbf24', '#ffffff'],
  ember: ['#c2410c', '#f97316', '#ffedd5', '#ffffff'],
  fire: ['#b91c1c', '#ef4444', '#fee2e2', '#ffffff'],
  leaf: ['#047857', '#10b981', '#d1fae5', '#ffffff'],
  rose: ['#be185d', '#ec4899', '#fce7f3', '#ffffff'],
  ink: ['#000000', '#1f2937', '#fbbf24', '#ffffff']
};
/* key: [frame, tone, glyph, number] */
var BADGE_ART = {
  first_class: ['medal', 'sky', 'step', ''],
  classes_25: ['medal', 'bronze', 'num', '25'],
  classes_50: ['medal', 'silver', 'num', '50'],
  classes_100: ['medal', 'gold', 'num', '100'],
  classes_250: ['medal', 'royal', 'num', '250'],
  classes_500: ['medal', 'navy', 'num', '500'],
  streak_4: ['hex', 'ember', 'flame', '4'],
  streak_12: ['hex', 'fire', 'flame', '12'],
  streak_26: ['hex', 'navy', 'flame', '26'],
  first_belt: ['shield', 'sky', 'belt', '#f97316'],
  belts_5: ['shield', 'royal', 'belt', '#2563eb'],
  black_belt: ['shield', 'ink', 'belt', '#111827'],
  tournament_1: ['seal', 'silver', 'trophy', ''],
  tournament_5: ['seal', 'gold', 'trophy', '5'],
  event_1: ['tile', 'sky', 'spark', ''],
  events_5: ['tile', 'rose', 'heart', ''],
  camp_1: ['tile', 'leaf', 'tent', ''],
  referral_1: ['tile', 'gold', 'friends', ''],
  respect: ['rosette', 'royal', 'bow', ''],
  leadership: ['rosette', 'gold', 'flag', ''],
  perseverance: ['rosette', 'leaf', 'peak', ''],
  helping_hand: ['rosette', 'rose', 'hand', ''],
  years_1: ['wreath', 'bronze', 'num', '1'],
  years_3: ['wreath', 'silver', 'num', '3'],
  years_5: ['wreath', 'gold', 'num', '5'],
  years_10: ['wreath', 'royal', 'num', '10']
};
function badgeArtFrame(frame, rim, face) {
  var i;
  var out = '';
  if (frame === 'hex') {
    return '<polygon points="48,5 85,26.5 85,69.5 48,91 11,69.5 11,26.5" fill="' + rim + '"/>' +
      '<polygon points="48,13 78,30.5 78,65.5 48,83 18,65.5 18,30.5" fill="' + face + '"/>';
  }
  if (frame === 'shield') {
    return '<path d="M48 5 85 17v29c0 23-16 38-37 46C27 84 11 69 11 46V17z" fill="' + rim + '"/>' +
      '<path d="M48 13 78 22.5V46c0 19-13 31-30 38-17-7-30-19-30-38V22.5z" fill="' + face + '"/>';
  }
  if (frame === 'seal') {
    var pts = [];
    for (i = 0; i < 32; i += 1) {
      var r = i % 2 ? 38 : 44;
      var a = Math.PI * i / 16;
      pts.push((48 + r * Math.sin(a)).toFixed(1) + ',' + (48 - r * Math.cos(a)).toFixed(1));
    }
    return '<polygon points="' + pts.join(' ') + '" fill="' + rim + '"/><circle cx="48" cy="48" r="33" fill="' + face + '"/>';
  }
  if (frame === 'tile') {
    return '<rect x="7" y="7" width="82" height="82" rx="24" fill="' + rim + '"/><rect x="14" y="14" width="68" height="68" rx="18" fill="' + face + '"/>';
  }
  if (frame === 'rosette') {
    out = '<path d="M34 62 26 92l11-6 7 8 6-26zM62 62l8 30-11-6-7 8-6-26z" fill="' + rim + '"/>';
    for (i = 0; i < 12; i += 1) {
      var b = Math.PI * i / 6;
      out += '<circle cx="' + (48 + 31 * Math.sin(b)).toFixed(1) + '" cy="' + (42 - 31 * Math.cos(b)).toFixed(1) + '" r="9" fill="' + rim + '"/>';
    }
    return out + '<circle cx="48" cy="42" r="33" fill="' + rim + '"/><circle cx="48" cy="42" r="27" fill="' + face + '"/>';
  }
  if (frame === 'wreath') {
    out = '<circle cx="48" cy="48" r="43" fill="' + rim + '"/><circle cx="48" cy="48" r="36" fill="' + face + '"/>';
    for (i = 0; i < 7; i += 1) {
      var c = Math.PI * (0.3 + i * 0.1);
      var x = 30.5 * Math.sin(c);
      var y = 48 - 30.5 * Math.cos(c);
      var turn = (c * 180 / Math.PI - 150).toFixed(0);
      out += '<ellipse cx="' + (48 - x).toFixed(1) + '" cy="' + y.toFixed(1) + '" rx="2.8" ry="6" fill="' + rim + '" transform="rotate(' + (-turn) + ' ' + (48 - x).toFixed(1) + ' ' + y.toFixed(1) + ')"/>' +
        '<ellipse cx="' + (48 + x).toFixed(1) + '" cy="' + y.toFixed(1) + '" rx="2.8" ry="6" fill="' + rim + '" transform="rotate(' + turn + ' ' + (48 + x).toFixed(1) + ' ' + y.toFixed(1) + ')"/>';
    }
    return out;
  }
  out = '<path d="M30 60 20 93l14-7 8 9 6-22zM66 60l10 33-14-7-8 9-6-22z" fill="' + face + '" stroke="' + rim + '" stroke-width="3" stroke-linejoin="round"/>';
  return out + '<circle cx="48" cy="42" r="37" fill="' + rim + '"/><circle cx="48" cy="42" r="30" fill="' + face + '"/>' +
    '<circle cx="48" cy="42" r="25" fill="none" stroke="' + rim + '" stroke-width="1.5" stroke-dasharray="1 5" stroke-linecap="round"/>';
}
function badgeArtNumber(text, x, y, size, color) {
  return '<text x="' + x + '" y="' + y + '" text-anchor="middle" font-family="system-ui,-apple-system,\'Segoe UI\',Roboto,sans-serif" font-weight="800" font-size="' + size + '" fill="' + color + '">' + text + '</text>';
}
function badgeArtGlyph(glyph, extra, ink, light, cy) {
  var s = ' fill="none" stroke="' + ink + '" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"';
  var t = 'translate(0 ' + (cy - 48) + ')';
  if (glyph === 'num') return badgeArtNumber(extra, 48, cy + (extra.length > 2 ? 8 : 10), extra.length > 2 ? 23 : 29, ink);
  if (glyph === 'step') {
    return '<g transform="' + t + '" fill="' + ink + '"><path d="M36 54c-5 0-8-5-7-12 1-6 4-10 8-10s6 4 6 10c0 7-3 12-7 12z"/><circle cx="37" cy="61" r="4.5"/>' +
      '<path d="M58 44c-4 0-7-5-7-12 0-6 2-10 6-10s7 4 8 10c1 7-2 12-7 12z"/><circle cx="59" cy="51" r="4.5"/></g>';
  }
  if (glyph === 'flame') {
    return '<g transform="' + t + '"><path d="M49 22c1 9 13 14 13 27 0 9-6 15-14 15s-14-6-14-15c0-6 3-10 6-13 0 5 2 7 4 7-1-8 1-15 5-21z" fill="' + light + '"/>' +
      '<path d="M48 44c3 4 6 6 6 11 0 4-3 6-6 6s-6-2-6-6c0-4 4-6 6-11z" fill="' + ink + '" opacity=".55"/></g>' +
      badgeArtNumber(extra, 48, cy + 31, 13, light);
  }
  if (glyph === 'belt') {
    return '<g transform="' + t + '"><rect x="22" y="38" width="52" height="11" rx="2.5" fill="' + extra + '" stroke="' + light + '" stroke-width="2"/>' +
      '<path d="M45 47 36 68l9 3 6-20zM51 47l9 21-9 3-6-20z" fill="' + extra + '" stroke="' + light + '" stroke-width="2" stroke-linejoin="round"/>' +
      '<rect x="41.5" y="36" width="13" height="15" rx="3" fill="' + extra + '" stroke="' + light + '" stroke-width="2"/></g>';
  }
  if (glyph === 'trophy') {
    return '<g transform="' + t + '"><path d="M36 30h24v10c0 8-5 14-12 14s-12-6-12-14z" fill="' + ink + '"/><path d="M36 34h-7c0 8 3 12 9 13M60 34h7c0 8-3 12-9 13"' + s + ' stroke-width="3.5"/>' +
      '<rect x="45.5" y="53" width="5" height="8" fill="' + ink + '"/><rect x="38" y="60" width="20" height="6" rx="2" fill="' + ink + '"/></g>' +
      (extra ? badgeArtNumber(extra, 48, cy - 1, 14, light) : '<path transform="' + t + '" d="m48 34 2 4.4 4.8.5-3.6 3.2 1 4.7-4.2-2.4-4.2 2.4 1-4.7-3.6-3.2 4.8-.5z" fill="' + light + '"/>');
  }
  if (glyph === 'spark') {
    return '<g transform="' + t + '" fill="' + ink + '"><path d="M46 26c2 12 6 16 18 18-12 2-16 6-18 18-2-12-6-16-18-18 12-2 16-6 18-18z"/>' +
      '<path d="M64 52c1 5 3 7 8 8-5 1-7 3-8 8-1-5-3-7-8-8 5-1 7-3 8-8z"/><circle cx="66" cy="30" r="3.5"/><circle cx="29" cy="62" r="2.5"/></g>';
  }
  if (glyph === 'heart') {
    return '<path transform="' + t + '" d="M48 68C36 59 27 52 27 42c0-7 5-12 11-12 4 0 8 2 10 6 2-4 6-6 10-6 6 0 11 5 11 12 0 10-9 17-21 26z" fill="' + ink + '"/>' + badgeArtNumber('5', 48, cy + 6, 17, light);
  }
  if (glyph === 'tent') {
    return '<g transform="' + t + '"><path d="M48 28 24 66h48z" fill="' + ink + '"/><path d="M48 44 40 66h16z" fill="' + light + '"/><path d="M48 28V20h9l-3 3.5 3 3.5h-9"' + s + ' stroke-width="2.5"/>' +
      '<path d="M20 66h56"' + s + ' stroke-width="3.5"/></g>';
  }
  if (glyph === 'friends') {
    return '<g transform="' + t + '" fill="' + ink + '"><circle cx="38" cy="38" r="7"/><path d="M25 66c0-10 6-16 13-16s13 6 13 16z"/>' +
      '<circle cx="60" cy="40" r="6" opacity=".7"/><path d="M49 66c0-9 5-14 11-14s11 5 11 14z" opacity=".7"/></g>';
  }
  if (glyph === 'bow') {
    return '<g transform="' + t + '"><circle cx="37" cy="33" r="6.5" fill="' + ink + '"/><path d="M43 42 59 49v20M59 49 44 56"' + s + '/></g>';
  }
  if (glyph === 'flag') {
    return '<g transform="' + t + '"><path d="M37 27v42"' + s + '/><path d="M37 29h26l-7 9 7 9H37z" fill="' + ink + '"/></g>';
  }
  if (glyph === 'peak') {
    return '<g transform="' + t + '"><path d="M24 66 42 34l9 14 6-8 15 26z" fill="' + ink + '"/><path d="m42 34 5.5 8.5-5.500 3.500-4.500-3.500z" fill="' + light + '"/><path d="M42 34V24h8l-2.500 3 2.500 3h-8"' + s + ' stroke-width="2.5"/></g>';
  }
  if (glyph === 'hand') {
    return '<g transform="' + t + '"><path d="M48 50c-7-5-11-9-11-14 0-4 3-6 6-6 2 0 4 1 5 3 1-2 3-3 5-3 3 0 6 2 6 6 0 5-4 9-11 14z" fill="' + ink + '"/>' +
      '<path d="M27 56c5 10 14 12 21 12s16-2 21-12"' + s + '/></g>';
  }
  return '<path transform="' + t + '" d="m48 28 6 13 14 1.500-10.500 9.500 3 14-12.500-7-12.500 7 3-14L28 42.500 42 41z" fill="' + ink + '"/>';
}
/** One badge as an SVG picture. An unknown key still draws: a plain blue medal with a star. */
function badgeArtSvg(key, size) {
  var spec = Object.prototype.hasOwnProperty.call(BADGE_ART, key) ? BADGE_ART[key] : ['medal', 'sky', 'star', ''];
  var tone = BADGE_ART_TONES[spec[1]];
  var dark = spec[1] === 'navy' || spec[1] === 'royal' || spec[1] === 'ink' || spec[1] === 'fire' || spec[1] === 'ember';
  var solid = spec[0] === 'hex' || spec[0] === 'shield' || spec[0] === 'rosette' || (spec[0] === 'medal' && dark);
  var face = solid ? tone[1] : tone[2];
  var ink = solid ? tone[3] : tone[0];
  var light = solid ? tone[2] : tone[3];
  var cy = spec[0] === 'medal' || spec[0] === 'rosette' ? 42 : spec[0] === 'shield' ? 46 : 48;
  var px = Number(size) > 0 ? Number(size) : 72;
  return '<svg class="badge-art" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="' + px + '" height="' + px + '" aria-hidden="true" focusable="false">' +
    badgeArtFrame(spec[0], tone[0], face) +
    '<path d="M22 34c6-12 16-18 26-18" fill="none" stroke="#ffffff" stroke-width="3" stroke-linecap="round" opacity="' + (solid ? '.35' : '.8') + '"/>' +
    badgeArtGlyph(spec[2], spec[3], ink, light, cy) + '</svg>';
}
/* BADGE-ART-CORE-END */

  root.CrmBadgeArt = { svg: badgeArtSvg, keys: Object.keys(BADGE_ART) };
})(typeof window !== 'undefined' ? window : globalThis);
