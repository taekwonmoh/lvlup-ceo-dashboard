/* Photo frames follow the belt. A black belt frame is black, and a
 * black belt shows one black stripe per degree on that frame. Shared by the
 * staff desk and the member portal. Color-belt frames stay as they are. */
(function (root) {
  function blackBeltRank(row) {
    var rank = String((row && row.beltRank) || '').toLowerCase();
    var name = String((row && (row.belt || row.rank || row.rankName)) || '').toLowerCase();
    var key = String((row && (row.rankKey || row.rankId || row.canonicalRankId || row.canonicalId)) || '').toLowerCase();
    var text = (rank + ' ' + name).replace(/[_/]+/g, ' ');
    if (rank === 'black') return true;
    if (/(^|[.\s_-])bb\d/.test(key) || key === 'black' || key === 'red_black' || key === 'black_black' || key.indexOf('red_black') >= 0) return true;
    // Color belts with a black stripe are not black belts.
    if ((/\bblack stripe\b/.test(text) || /\bblack solid\b/.test(text)) && !/\bblack belt\b/.test(text) && key !== 'black_black') return false;
    if (/\bred\s+black\b/.test(text) || /\bblack belt\b/.test(text) || /\bdegree black\b/.test(text)) return true;
    if (name === 'black' || rank === 'black belt') return true;
    if (/\b\d+(st|nd|rd|th)\s+dan\b/.test(text)) return true;
    return false;
  }

  function beltFrame(row) {
    if (!row || row.role === 'parent') return 'belt-parent';
    var name = String(row.belt || row.rank || row.rankName || '').toLowerCase();
    if (blackBeltRank(row)) return 'belt-black';
    if (name.indexOf('yellow') >= 0) return 'belt-yellow';
    if (name.indexOf('white') >= 0 || name === 'new') return 'belt-white';
    if (name.indexOf('green') >= 0) return 'belt-green';
    if (/\bgold\b/.test(name)) return 'belt-rank-gold';
    return 'belt-gold';
  }

  /** Degree 1–9. Recommended and decided names keep the same degree number.
   * Red / Black is a black-belt frame with no degree stripes. */
  function blackBeltDegree(row) {
    if (!blackBeltRank(row)) return 0;
    var key = String((row && (row.rankKey || row.rankId || row.canonicalRankId || row.canonicalId)) || '').toLowerCase();
    var text = String((row && [row.belt, row.rank, row.rankName, row.beltRank].filter(Boolean).join(' ')) || '').toLowerCase().replace(/[_/]+/g, ' ');
    var fromKey = key.match(/(?:^|[.\s_-])bb([1-9])\b/);
    if (fromKey) return Number(fromKey[1]);
    var fromName = text.match(/\b([1-9])(?:st|nd|rd|th)\s+(?:degree|dan)\b/);
    if (fromName) return Number(fromName[1]);
    if (/\bred\s+black\b/.test(text) || key === 'red_black' || key.indexOf('red_black') >= 0) return 0;
    return 0;
  }

  function degreeBarsHtml(row) {
    var n = blackBeltDegree(row);
    // The 6th degree and up keep the plain black ring.
    if (!n || n > 5) return '';
    var bars = '';
    for (var i = 0; i < n; i++) bars += '<i></i>';
    return '<span class="degree-bars" data-degree="' + n + '" aria-hidden="true">' + bars + '</span>';
  }

  function avatarClass(row) {
    return 'avatar ' + beltFrame(row);
  }

  root.CrmBeltFrame = {
    blackBeltRank: blackBeltRank,
    beltFrame: beltFrame,
    blackBeltDegree: blackBeltDegree,
    degreeBarsHtml: degreeBarsHtml,
    avatarClass: avatarClass,
  };
})(typeof window !== 'undefined' ? window : globalThis);
