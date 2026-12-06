/* Static service-area geography for the student map — approximate centroids only.
 *
 * Privacy: the student map plots AGGREGATES by postal code, never a member's home. These
 * are coarse postal-code and school centroids for the Dane County, WI service area, held
 * on-device. Nothing here is a member address, and no external geocoder is ever called —
 * member data never leaves the app. Coordinates are approximate and for relative
 * placement only. A postal code not in this table is counted but drawn off-map. */
(function (root) {
  // School approximate locations (lat, lng). Go Ninja sites are nudged off their LVLUP
  // twin so both pins are visible.
  var SCHOOLS = {
    waunakee: { name: 'Waunakee', lat: 43.1817, lng: -89.4557 },
    eastmad: { name: 'East Madison', lat: 43.0931, lng: -89.3120 },
    verona: { name: 'Verona', lat: 42.9906, lng: -89.5337 },
    deforest: { name: 'DeForest', lat: 43.2447, lng: -89.3454 },
    goninjaW: { name: 'Go Ninja Waunakee', lat: 43.1720, lng: -89.4700 },
    goninjaV: { name: 'Go Ninja Verona', lat: 42.9810, lng: -89.5460 },
  };

  // Approximate postal-code centroids for the service area.
  var POSTALS = {
    '53597': { lat: 43.180, lng: -89.440 }, // Waunakee
    '53532': { lat: 43.220, lng: -89.330 }, // DeForest
    '53593': { lat: 42.990, lng: -89.520 }, // Verona
    '53562': { lat: 43.100, lng: -89.520 }, // Middleton
    '53598': { lat: 43.220, lng: -89.350 }, // Windsor
    '53590': { lat: 43.180, lng: -89.220 }, // Sun Prairie
    '53704': { lat: 43.120, lng: -89.330 }, // Madison NE
    '53714': { lat: 43.100, lng: -89.300 }, // Madison E
    '53716': { lat: 43.050, lng: -89.300 }, // Madison SE
    '53718': { lat: 43.080, lng: -89.270 }, // Madison far E
    '53705': { lat: 43.070, lng: -89.450 }, // Madison W
    '53711': { lat: 43.030, lng: -89.450 }, // Madison SW
    '53713': { lat: 43.020, lng: -89.400 }, // Madison S
    '53715': { lat: 43.060, lng: -89.400 }, // Madison central
    '53703': { lat: 43.080, lng: -89.380 }, // Madison isthmus
    '53719': { lat: 43.040, lng: -89.500 }, // Madison SW
    '53558': { lat: 43.010, lng: -89.280 }, // McFarland
    '53589': { lat: 42.920, lng: -89.220 }, // Stoughton
    '53527': { lat: 43.080, lng: -89.200 }, // Cottage Grove
    '53529': { lat: 43.250, lng: -89.500 }, // Dane
    '53572': { lat: 43.000, lng: -89.730 }, // Mount Horeb
    '53528': { lat: 43.110, lng: -89.650 }, // Cross Plains
    '53559': { lat: 43.170, lng: -89.070 }, // Marshall
    '53517': { lat: 43.130, lng: -89.740 }, // Black Earth
    '53560': { lat: 43.170, lng: -89.790 }, // Mazomanie
    '53523': { lat: 43.000, lng: -89.010 }, // Cambridge
  };

  // Bounding box for the simple equirectangular projection.
  var BOUNDS = { minLat: 42.85, maxLat: 43.30, minLng: -89.85, maxLng: -89.00 };

  function project(lat, lng, w, h, pad) {
    pad = pad || 0;
    var iw = w - pad * 2, ih = h - pad * 2;
    var x = pad + ((lng - BOUNDS.minLng) / (BOUNDS.maxLng - BOUNDS.minLng)) * iw;
    var y = pad + ((BOUNDS.maxLat - lat) / (BOUNDS.maxLat - BOUNDS.minLat)) * ih;
    return { x: x, y: y };
  }

  root.CrmGeoCentroids = {
    SCHOOLS: SCHOOLS,
    POSTALS: POSTALS,
    BOUNDS: BOUNDS,
    project: project,
    postal: function (code) { return POSTALS[String(code || '').trim()] || null; },
    school: function (id) { return SCHOOLS[id] || null; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
