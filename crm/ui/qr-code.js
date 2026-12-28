/* ============================================
   Go Ninja: the QR code of a party's guest link

   GnQr.make(link)                     { size, isDark(x, y) }, without the white edge around it
   GnQr.poster(canvas, party)          draws the picture to print or post
   GnQr.show(box, party, buttonClass)  puts that picture and a "Save the QR code" button on the page
     party  { link, title, lines: ['Saturday, March 13, 2027', ...], date: '2027-03-13' }

   Made here and nowhere else, so no other company is told the link. The same file is used on
   goninja.net (js/party-qr.js) and in the staff CRM (crm/ui/qr-code.js). Change both together.
   ============================================ */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GnQr = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // --- The code itself: bytes, error correction M, versions 1 to 40 ---

  // From the QR standard, for error correction M: error bytes in each block, and how many blocks.
  const ERROR_BYTES = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26].concat(new Array(19).fill(28));
  const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
  const EDGE = 4; // the white edge every reader needs, in squares

  /** Where the small squares sit, along both sides. */
  function smallSquares(version) {
    if (version === 1) return [];
    const count = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    const at = [6];
    for (let i = count - 2; i >= 0; i -= 1) at.push(version * 4 + 10 - i * step);
    return at;
  }

  /** Data and error bytes together. */
  function allBytes(version) {
    let bits = (16 * version + 128) * version + 64;
    if (version > 1) {
      const count = Math.floor(version / 7) + 2;
      bits -= (25 * count - 10) * count - 55;
      if (version > 6) bits -= 36;
    }
    return bits >> 3;
  }
  function dataBytes(version) { return allBytes(version) - ERROR_BYTES[version - 1] * BLOCKS[version - 1]; }

  function times(a, b) {
    let out = 0;
    for (let i = 7; i >= 0; i -= 1) {
      out = (out << 1) ^ ((out >> 7) * 0x11d);
      out ^= ((b >> i) & 1) * a;
    }
    return out;
  }
  function divisor(degree) {
    const out = new Array(degree).fill(0);
    out[degree - 1] = 1;
    let power = 1;
    for (let i = 0; i < degree; i += 1) {
      for (let j = 0; j < degree; j += 1) out[j] = times(out[j], power) ^ (j + 1 < degree ? out[j + 1] : 0);
      power = times(power, 2);
    }
    return out;
  }
  function errorBytes(data, by) {
    const out = new Array(by.length).fill(0);
    data.forEach(byte => {
      const factor = byte ^ out.shift();
      out.push(0);
      by.forEach((value, i) => { out[i] ^= times(value, factor); });
    });
    return out;
  }

  /** The text as the bytes that go into the code, in the order they are drawn. */
  function codewords(bytes, version) {
    const room = dataBytes(version) * 8;
    const bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1); };
    put(4, 4); // bytes
    put(bytes.length, version < 10 ? 8 : 16);
    bytes.forEach(byte => put(byte, 8));
    put(0, Math.min(4, room - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) put(pad, 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));

    const count = BLOCKS[version - 1];
    const short = Math.floor(data.length / count);
    const longer = count - data.length % count; // the blocks from this one on hold one byte more
    const by = divisor(ERROR_BYTES[version - 1]);
    const blocks = [];
    for (let i = 0, at = 0; i < count; i += 1) {
      const end = at + short + (i >= longer ? 1 : 0);
      blocks.push(data.slice(at, end));
      at = end;
    }
    const out = [];
    for (let i = 0; i <= short; i += 1) blocks.forEach(block => { if (i < block.length) out.push(block[i]); });
    const errors = blocks.map(block => errorBytes(block, by));
    by.forEach((value, i) => errors.forEach(block => out.push(block[i])));
    return out;
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, x => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
  ];

  /** How hard a picture is to read. The standard counts long runs, squares, false corners, and too much of one color. */
  function badness(grid) {
    const size = grid.length;
    let bad = 0;
    let dark = 0;
    const line = get => {
      let run = 0;
      let row = '';
      for (let i = 0; i < size; i += 1) {
        const now = get(i);
        run = i && now === get(i - 1) ? run + 1 : 1;
        if (run === 5) bad += 3; else if (run > 5) bad += 1;
        row += now ? '1' : '0';
      }
      for (let i = 0; i + 11 <= size; i += 1) {
        const part = row.slice(i, i + 11);
        if (part === '10111010000' || part === '00001011101') bad += 40;
      }
    };
    for (let a = 0; a < size; a += 1) {
      line(i => grid[a][i]);
      line(i => grid[i][a]);
      for (let b = 0; b < size; b += 1) {
        if (grid[a][b]) dark += 1;
        if (a && b && grid[a][b] === grid[a - 1][b] && grid[a][b] === grid[a][b - 1] && grid[a][b] === grid[a - 1][b - 1]) bad += 3;
      }
    }
    return bad + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  }

  function make(link) {
    const bytes = Array.from(new TextEncoder().encode(String(link)));
    let version = 1;
    while (version <= 40 && bytes.length * 8 + (version < 10 ? 12 : 20) > dataBytes(version) * 8) version += 1;
    if (version > 40) throw new RangeError('This link is too long for a QR code.');

    const size = version * 4 + 17;
    const grid = Array.from({ length: size }, () => new Array(size).fill(false));
    const fixed = Array.from({ length: size }, () => new Array(size).fill(false)); // not part of the data
    const set = (x, y, on) => { grid[y][x] = !!on; fixed[y][x] = true; };

    for (let i = 0; i < size; i += 1) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(([cx, cy]) => {
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const far = Math.max(Math.abs(dx), Math.abs(dy));
          if (grid[cy + dy] && grid[cy + dy][cx + dx] !== undefined) set(cx + dx, cy + dy, far !== 2 && far !== 4);
        }
      }
    });
    const small = smallSquares(version);
    const last = small.length - 1;
    small.forEach((cx, i) => small.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // the big corners are there
      for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
    if (version > 6) {
      let rest = version;
      for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
      const bits = (version << 12) | rest;
      for (let i = 0; i < 18; i += 1) {
        const a = size - 11 + i % 3;
        const b = Math.floor(i / 3);
        set(a, b, (bits >> i) & 1);
        set(b, a, (bits >> i) & 1);
      }
    }
    const format = mask => { // error correction M is 0, so only the mask is in it
      let rest = mask;
      for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
      const bits = ((mask << 10) | rest) ^ 0x5412;
      const bit = i => (bits >> i) & 1;
      for (let i = 0; i <= 5; i += 1) set(8, i, bit(i));
      set(8, 7, bit(6));
      set(8, 8, bit(7));
      set(7, 8, bit(8));
      for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i));
      set(8, size - 8, true);
    };
    format(0); // keeps its place free while the data goes in

    const words = codewords(bytes, version);
    let at = 0;
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right = 5; // the dotted line
      const up = ((right + 1) & 2) === 0;
      for (let step = 0; step < size; step += 1) {
        const y = up ? size - 1 - step : step;
        for (let x = right; x > right - 2; x -= 1) {
          if (fixed[y][x]) continue;
          grid[y][x] = at < words.length * 8 && ((words[at >> 3] >> (7 - (at & 7))) & 1) === 1;
          at += 1;
        }
      }
    }

    const turn = mask => { // twice puts it back
      for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (!fixed[y][x] && MASKS[mask](x, y)) grid[y][x] = !grid[y][x];
    };
    let best = 0;
    let least = Infinity;
    MASKS.forEach((test, mask) => {
      turn(mask);
      format(mask);
      const bad = badness(grid);
      if (bad < least) { best = mask; least = bad; }
      turn(mask);
    });
    turn(best);
    format(best);
    return { size, isDark: (x, y) => !!(grid[y] && grid[y][x]) };
  }

  // --- The picture to print or post ---

  const WIDTH = 1200;
  const SIDE = 90;
  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  /** Breaks at spaces, and inside a word only when the word alone is too wide, as a long link is. */
  function wrap(ctx, text, room) {
    const out = [];
    let line = '';
    String(text).split(/\s+/).filter(Boolean).forEach(word => {
      const longer = line ? line + ' ' + word : word;
      if (ctx.measureText(longer).width <= room) { line = longer; return; }
      if (line) out.push(line);
      line = '';
      Array.from(word).forEach(ch => {
        if (line && ctx.measureText(line + ch).width > room) { out.push(line); line = ''; }
        line += ch;
      });
    });
    return line ? out.concat(line) : out;
  }

  function poster(canvas, party) {
    // The host page is the family's private key. It never goes on a picture that people post.
    if (/\/(h\/|party-host)/i.test(party.link)) throw new Error('Only the guest link goes in the QR code.');
    const code = make(party.link);
    const ctx = canvas.getContext('2d');
    const rows = [];
    let y = 80;
    const say = (text, weight, most, least, color, gap, parts) => {
      let size = most;
      const tooWide = () => {
        ctx.font = weight + ' ' + size + 'px ' + FONT;
        return (parts || [text]).some(part => ctx.measureText(part).width > WIDTH - SIDE * 2);
      };
      while (tooWide() && size > least) size -= 2; // smaller first, then on two lines
      wrap(ctx, text, WIDTH - SIDE * 2).forEach(words => {
        y += Math.round(size * 1.25);
        rows.push({ words, font: ctx.font, color, y: y - Math.round(size * 0.3) });
      });
      y += gap;
    };
    say(party.title, 800, 92, 56, '#0a0a0a', 20, party.title.split(' ')); // only a long name makes it smaller
    (party.lines || []).filter(Boolean).forEach((line, i) => say(line, i ? 500 : 700, 46, 36, '#262626', 4));
    y += 24;
    const square = Math.floor(860 / (code.size + EDGE * 2)); // whole dots, so every edge is sharp
    const wide = square * (code.size + EDGE * 2);
    const top = y;
    y += wide + 8;
    say('Scan to say you are coming', 800, 62, 62, '#b91c1c', 14);
    say(party.link.replace(/^https?:\/\//, ''), 600, 42, 30, '#0a0a0a', 0);
    y += 80;

    canvas.width = WIDTH;
    canvas.height = y; // this also clears the canvas and its settings
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, WIDTH, y);
    ctx.textAlign = 'center';
    rows.forEach(row => { ctx.font = row.font; ctx.fillStyle = row.color; ctx.fillText(row.words, WIDTH / 2, row.y); });
    ctx.fillStyle = '#000000';
    const left = Math.floor((WIDTH - wide) / 2);
    for (let b = 0; b < code.size; b += 1) {
      for (let a = 0; a < code.size; a += 1) if (code.isDark(a, b)) ctx.fillRect(left + (a + EDGE) * square, top + (b + EDGE) * square, square, square);
    }
    return canvas;
  }

  function fileName(party) { return 'go-ninja-party' + (/^\d{4}-\d\d-\d\d$/.test(party.date || '') ? '-' + party.date.slice(5).replace('-', '') : '') + '.png'; }

  function download(url, name) {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  /** Draws after the page is up. A browser that cannot draw it shows no box at all. */
  function show(box, party, buttonClass) {
    box.hidden = true;
    return new Promise(done => setTimeout(done, 0))
      .then(() => new Promise(done => poster(document.createElement('canvas'), party).toBlob(done, 'image/png')))
      .then(blob => {
        if (!blob) return;
        const name = fileName(party);
        const file = new File([blob], name, { type: 'image/png' }); // ready before the tap, or an iPhone will not share it
        const url = URL.createObjectURL(blob);
        const img = document.createElement('img');
        const button = document.createElement('button');
        const said = document.createElement('p');
        img.src = url;
        img.alt = 'QR code for the guest link ' + party.link.replace(/^https?:\/\//, '');
        button.type = 'button';
        button.className = buttonClass || '';
        button.textContent = 'Save the QR code';
        said.className = 'gp-said';
        said.setAttribute('role', 'status');
        const touch = () => !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
        const apple = () => /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent); // an iPad says it is a Macintosh
        const keep = () => {
          download(url, name);
          said.textContent = touch() ? 'If you cannot find the picture, press and hold it here to save it.' : 'Saved in your downloads as ' + name + '.';
        };
        button.addEventListener('click', () => {
          said.textContent = '';
          // On an iPhone or iPad the share sheet has Save Image. On Android it may only have apps to send to, so that and a computer download.
          if (!touch() || !apple() || !navigator.canShare || !navigator.canShare({ files: [file] })) { keep(); return; }
          navigator.share({ files: [file] }).catch(err => { if (!err || err.name !== 'AbortError') keep(); }); // AbortError: they closed it
        });
        box.append(img, button, said);
        box.hidden = false;
      })
      .catch(() => { /* the link itself is still on the page */ });
  }

  return { make, poster, fileName, show };
});
