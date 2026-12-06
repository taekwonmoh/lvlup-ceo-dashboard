/* Student map renderer — a self-contained inline SVG, no external map tiles.
 *
 * Draws the service area with each school as a pin and a bubble per postal code sized by
 * how many students live there, colored by the school most of them attend. It plots
 * AGGREGATES only (postal → count); no member home is ever drawn and no map tiles or
 * geocoder are fetched. Input is an aggregation (live from /v1/geo/students, or built
 * from the sample roster in preview). Returns an SVG string so it drops into the staff
 * UI's string-render. */
(function (root) {
  var geo = null;
  function cents() { return geo || (geo = root.CrmGeoCentroids); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Distinct, colorblind-friendly-ish hues per school (both themes).
  var SCHOOL_COLOR = {
    waunakee: '#2b6cff', eastmad: '#e8590c', verona: '#0ca678',
    deforest: '#ae3ec9', goninjaW: '#1098ad', goninjaV: '#f08c00',
  };
  function schoolColor(id) { return SCHOOL_COLOR[id] || '#748199'; }

  function dominantSchool(bySchool) {
    var best = null, n = -1;
    Object.keys(bySchool || {}).forEach(function (k) { if (bySchool[k] > n) { n = bySchool[k]; best = k; } });
    return best;
  }

  // Build an aggregation from a members array: each needs a school id and a postal.
  // members: [{ school|location, postal|address_postal }]
  function buildAgg(members) {
    var byPostal = {};
    var located = 0, offMap = 0, total = 0;
    (members || []).forEach(function (m) {
      total++;
      var postal = String((m.postal != null ? m.postal : m.address_postal) || '').trim();
      var school = String(m.school != null ? m.school : m.location || '').trim();
      if (!postal || !cents().postal(postal)) { offMap++; return; }
      located++;
      if (!byPostal[postal]) byPostal[postal] = { postal: postal, count: 0, bySchool: {} };
      byPostal[postal].count++;
      if (school) byPostal[postal].bySchool[school] = (byPostal[postal].bySchool[school] || 0) + 1;
    });
    return { points: Object.keys(byPostal).map(function (k) { return byPostal[k]; }), total: total, located: located, offMap: offMap };
  }

  // Normalize the backend response ({ points, total, located, offMap }).
  function aggFromApi(body) {
    if (!body || !body.points) return { points: [], total: 0, located: 0, offMap: 0 };
    return {
      points: body.points.map(function (p) { return { postal: String(p.postal), count: Number(p.count) || 0, bySchool: p.bySchool || {} }; }),
      total: Number(body.total) || 0, located: Number(body.located) || 0, offMap: Number(body.offMap) || 0,
    };
  }

  function bubbleR(count, maxCount) {
    var t = maxCount > 0 ? count / maxCount : 0;
    return Math.max(5, Math.min(30, 5 + Math.sqrt(t) * 25));
  }

  // opts: { schools: [schoolId...] to pin (default all), width, height }
  function svg(agg, opts) {
    opts = opts || {};
    var W = opts.width || 640, H = opts.height || 430, PAD = 26;
    var c = cents();
    var points = (agg && agg.points) || [];
    var maxCount = points.reduce(function (m, p) { return Math.max(m, p.count); }, 0);

    var schoolIds = opts.schools && opts.schools.length ? opts.schools : Object.keys(c.SCHOOLS);

    var bubbles = points.slice().sort(function (a, b) { return b.count - a.count; }).map(function (p) {
      var ctr = c.postal(p.postal); if (!ctr) return '';
      var pt = c.project(ctr.lat, ctr.lng, W, H, PAD);
      var r = bubbleR(p.count, maxCount);
      var col = schoolColor(dominantSchool(p.bySchool));
      var label = r >= 12 ? '<text x="' + pt.x.toFixed(1) + '" y="' + (pt.y + 4).toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">' + p.count + '</text>' : '';
      return '<circle cx="' + pt.x.toFixed(1) + '" cy="' + pt.y.toFixed(1) + '" r="' + r.toFixed(1) + '" fill="' + col + '" fill-opacity="0.55" stroke="' + col + '" stroke-width="1.5"><title>' + esc(p.postal) + ' · ' + p.count + ' student' + (p.count === 1 ? '' : 's') + '</title></circle>' + label;
    }).join('');

    var pins = schoolIds.map(function (id) {
      var s = c.school(id); if (!s) return '';
      var pt = c.project(s.lat, s.lng, W, H, PAD);
      var col = schoolColor(id);
      // A pin: a filled teardrop-ish marker (triangle + dot) so schools stand out from bubbles.
      return '<g><path d="M' + pt.x.toFixed(1) + ' ' + (pt.y - 13).toFixed(1) + ' l7 13 l-14 0 z" fill="' + col + '" stroke="#fff" stroke-width="1.3"/>' +
        '<circle cx="' + pt.x.toFixed(1) + '" cy="' + (pt.y - 10).toFixed(1) + '" r="4.5" fill="#fff"/>' +
        '<circle cx="' + pt.x.toFixed(1) + '" cy="' + (pt.y - 10).toFixed(1) + '" r="2.3" fill="' + col + '"/>' +
        '<title>' + esc(s.name) + '</title></g>';
    }).join('');

    return '<svg class="geo-svg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Where students live by postal code" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="1" y="1" width="' + (W - 2) + '" height="' + (H - 2) + '" rx="12" fill="#eef2f8" stroke="#d7deea"/>' +
      bubbles + pins +
      '</svg>';
  }

  // A small HTML legend for the school colors present.
  function legend(schoolIds) {
    var c = cents();
    return '<div class="geo-legend">' + (schoolIds || Object.keys(c.SCHOOLS)).map(function (id) {
      var s = c.school(id); if (!s) return '';
      return '<span class="geo-leg"><span class="geo-dot" style="background:' + schoolColor(id) + '"></span>' + esc(s.name) + '</span>';
    }).join('') + '</div>';
  }

  root.CrmGeoMap = {
    svg: svg, legend: legend, buildAgg: buildAgg, aggFromApi: aggFromApi, schoolColor: schoolColor,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
