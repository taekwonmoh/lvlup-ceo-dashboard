/* One card per Pro Shop product. The catalog holds a row for every size and color, so rows
   with the same name and category are shown together. A card name saved on a row
   (productGroup) moves it to another card. Nothing here changes or merges a saved row.
   Size order follows the member shop (members/crm-preview/portal-model.js, lvlupma.com). */
(function (root) {
  var QUOTES = /["'‘’“”„‟′″‹›«»]/g;
  var NUMBER_PREFIX = /^\d+\.\s*/;

  var SIZE_RANKS = {
    yxs: 10, 'youth xs': 10, 'youth x small': 10, 'youth xsmall': 10, 'youth xsm': 10, 'yth xsm': 10, ythxsm: 10, 'yth xxs': 10,
    ys: 20, 'youth small': 20, 'youth s': 20, 'youth sm': 20, 'yth sm': 20, 'yth s': 20, 'yth small': 20, 'child small': 18,
    ym: 30, 'youth medium': 30, 'youth m': 30, 'youth med': 30, 'yth med': 30, 'yth m': 30, 'yth medium': 30, 'youth mediun': 30, 'child medium': 28, 'yth m/l': 35, 'youth s/m': 25,
    yl: 40, 'youth large': 40, 'youth l': 40, 'youth lg': 40, 'yth lg': 40, 'yth l': 40, 'yth large': 40, 'youth latge': 40, 'child large': 38,
    yxl: 50, 'youth xl': 50, 'youth x large': 50, 'youth xlg': 50, 'yth xl': 50, 'yth xlg': 50, 'youth x/l': 50, 'yth x/l': 50,
    xxs: 60, axxs: 60,
    xs: 70, 'x small': 70, xsmall: 70, axs: 70, 'adult xs': 70,
    s: 80, small: 80, as: 80, 'adult s': 80, 'adult small': 80,
    m: 90, medium: 90, am: 90, 'adult m': 90, 'adult medium': 90,
    l: 100, large: 100, al: 100, 'adult l': 100, 'adult large': 100,
    xl: 110, 'x large': 110, xlarge: 110, axl: 110, 'adult xl': 110, 'adult x large': 110, xlg: 110, 'adulte xl': 110,
    '2xl': 120, xxl: 120, a2xl: 120, axxl: 120, 'adult xxl': 120, 'adult 2x': 120, '2x large': 120, '2x': 120,
    '3xl': 130, xxxl: 130, a3xl: 130, 'adult xxxl': 130, 'adult 3x': 130, '3x': 130, '3x large': 130,
    '4xl': 140, xxxxl: 140, a4xl: 140, '4x': 140,
    's/m': 85, 'm/l': 95, 'l/xl': 105,
    child: 5, youth: 15, junior: 55, teen: 75, 'teen/adult': 78, adult: 88, tiger: 12,
  };

  function cleanName(name) {
    return String(name || '').replace(NUMBER_PREFIX, '').replace(QUOTES, '').replace(/\s+/g, ' ').trim();
  }

  function variantLabel(variant) {
    if (!variant) return '';
    if (typeof variant === 'string') return variant.trim();
    return String(variant.label || [variant.size, variant.colorName, variant.rank].filter(Boolean).join(' / ')).trim();
  }

  function parts(label) {
    return String(label || '').split(',').map(function (part) { return part.replace(/\s+/g, ' ').trim(); }).filter(Boolean);
  }

  /** "Red, YM" and "ym, red" are the same choice. */
  function labelKey(label) {
    var seen = {};
    return parts(label).map(function (part) { return part.toLowerCase(); }).filter(function (part) {
      if (seen[part]) return false;
      seen[part] = true;
      return true;
    }).sort().join('\u0001');
  }

  /** GymDesk repeats some labels ("Red, Red"). Show those once. */
  function displayLabel(label) {
    var list = parts(label);
    if (!list.length) return 'Standard';
    var same = list.every(function (part) { return part.toLowerCase() === list[0].toLowerCase(); });
    return same ? list[0] : list.join(', ');
  }

  function sizeRank(token) {
    var key = token.toLowerCase().replace(/[:.\-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (Object.prototype.hasOwnProperty.call(SIZE_RANKS, key)) return SIZE_RANKS[key];
    var each = key.replace(/\s+each$/, '');
    return each !== key && Object.prototype.hasOwnProperty.call(SIZE_RANKS, each) ? SIZE_RANKS[each] + 0.4 : null;
  }

  function sizeNumber(token) {
    // Uniform sizes run 000, 00, 0, 1, 2.
    if (/^0+$/.test(token)) return 1 - token.length;
    var match = token.match(/^#?(\d+(?:\.\d+)?)(?:'|''|"| foot| feet|oz)?$/i)
      || token.match(/^(?:junior|teen|tiger|adult|youth|child)\s+(\d+(?:\.\d+)?)(?:"|')?$/i)
      || token.match(/#(\d+(?:\.\d+)?)$/);
    return match ? Number(match[1]) : null;
  }

  function sortKey(label) {
    var words = [];
    var sizes = [];
    parts(label).forEach(function (part) {
      part.split(/\s+[-\/]\s+/).forEach(function (token) {
        var rank = sizeRank(token);
        var number = rank == null ? sizeNumber(token) : null;
        if (rank != null) sizes.push([1, rank]);
        else if (number != null) sizes.push([0, number]);
        else words.push(token.toLowerCase());
      });
    });
    return { words: words.join(' '), sizes: sizes };
  }

  /** Color first, then smallest to largest. */
  function compareLabels(a, b) {
    var left = sortKey(a);
    var right = sortKey(b);
    var words = left.words.localeCompare(right.words);
    if (words) return words;
    for (var i = 0; i < Math.max(left.sizes.length, right.sizes.length); i += 1) {
      if (!left.sizes[i]) return -1;
      if (!right.sizes[i]) return 1;
      var by = left.sizes[i][0] - right.sizes[i][0] || left.sizes[i][1] - right.sizes[i][1];
      if (by) return by;
    }
    return String(a).localeCompare(String(b));
  }

  function addOption(group, item, label, stockOf) {
    var option = {
      key: item.id + '\t' + label,
      itemId: item.id,
      variant: label,
      label: displayLabel(label),
      priceCents: Number(item.priceCents) || 0,
      photoUrl: item.photoUrl || '',
    };
    // Two rows for the same size at the same price are one choice. Sell from the row this
    // school has pieces of. At different prices staff have to see both.
    var same = labelKey(label) + '\t' + option.priceCents;
    var at = group.choice[same];
    if (at == null) {
      group.choice[same] = group.options.length;
      group.options.push(option);
    } else if (stockOf && (stockOf(item) || 0) > (stockOf(group.byId[group.options[at].itemId]) || 0)) {
      group.options[at] = option;
    }
  }

  /**
   * Cards for these rows, in the order the rows come. `rows` keeps every row, so a
   * duplicate is never out of sight in Inventory. `options` is what can be chosen.
   */
  function groupItems(items, stockOf) {
    var groups = [];
    var byName = {};
    function open(name, category) {
      var group = { name: name, category: category || '', rows: [], options: [], byId: {}, choice: {} };
      var key = cleanName(name).toLowerCase();
      (byName[key] = byName[key] || []).push(group);
      groups.push(group);
      return group;
    }
    function find(name, category, anyCategory) {
      var list = byName[cleanName(name).toLowerCase()] || [];
      return list.filter(function (group) { return group.category === (category || ''); })[0] || (anyCategory ? list[0] : null);
    }
    function place(item, name, anyCategory) {
      var group = find(name, item.category, anyCategory) || open(name, item.category);
      group.rows.push(item);
      group.byId[item.id] = item;
    }
    var rows = (items || []).filter(Boolean);
    rows.forEach(function (item) { if (!item.productGroup) place(item, item.name, false); });
    rows.forEach(function (item) { if (item.productGroup) place(item, item.productGroup, true); });
    var order = {};
    rows.forEach(function (item, index) { order[item.id] = index; });
    groups.forEach(function (group) {
      group.rows.forEach(function (item) {
        var labels = (item.variants || []).map(variantLabel).filter(Boolean);
        (labels.length ? labels : ['']).forEach(function (label) { addOption(group, item, label, stockOf); });
      });
      group.rows.sort(function (a, b) {
        return compareLabels(variantLabel((a.variants || [])[0]), variantLabel((b.variants || [])[0])) || order[a.id] - order[b.id];
      });
      group.options.sort(function (a, b) { return compareLabels(a.variant, b.variant) || a.priceCents - b.priceCents; });
      group.id = group.rows.reduce(function (first, item) { return order[item.id] < order[first] ? item.id : first; }, group.rows[0].id);
      var unnumbered = group.rows.filter(function (item) { return item.productGroup || !NUMBER_PREFIX.test(item.name); })[0] || group.rows[0];
      group.name = unnumbered.productGroup || String(unnumbered.name || '').replace(NUMBER_PREFIX, '').trim() || unnumbered.name;
      var prices = group.options.map(function (option) { return option.priceCents; });
      group.minPriceCents = Math.min.apply(null, prices);
      group.maxPriceCents = Math.max.apply(null, prices);
      group.photoUrl = (group.rows.filter(function (item) { return item.photoUrl; })[0] || {}).photoUrl || '';
      delete group.choice;
    });
    return groups.sort(function (a, b) { return order[a.id] - order[b.id]; });
  }

  root.CrmShopGroups = {
    groupItems: groupItems,
    variantLabel: variantLabel,
    labelKey: labelKey,
    compareLabels: compareLabels,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
