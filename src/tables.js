// Turns positioned content items into nested HTML 4 tables (recursive
// XY-cut): split the page into horizontal bands wherever there is a clear
// gap, split each band into columns the same way, and repeat. The result
// needs no CSS at all, which is what Netscape 7 (and the 2003 web) used.
// The proxy's own files are linked from the page's own site (root-relative),
// so the browser fetches them exactly as it fetched the page. A made-up host
// such as http://retroproxy/ broke in Mozilla 1.3, whose URL fixup turned it
// into www.retroproxy.com.
export const OWN = '/__retroproxy/';
export const SPACER = OWN + 's.gif';
const MAX_GAP = Number(process.env.MAX_GAP || 48);

const spacer = (w, h) => `<img src="${SPACER}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" border="0" alt="">`;

function bbox(items) {
  let x = Infinity, y = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const i of items) {
    x = Math.min(x, i.x);
    y = Math.min(y, i.y);
    x2 = Math.max(x2, i.x + i.w);
    y2 = Math.max(y2, i.y + i.h);
  }
  return { x, y, w: x2 - x, h: y2 - y };
}

// Group items into bands along one axis, cutting wherever nothing overlaps.
function bands(items, axis, tolerance) {
  const pos = axis === 'y' ? 'y' : 'x';
  const size = axis === 'y' ? 'h' : 'w';
  const sorted = [...items].sort((a, b) => a[pos] - b[pos]);
  const groups = [];
  let cur = null;
  for (const it of sorted) {
    const start = it[pos];
    const end = it[pos] + it[size];
    if (cur && start < cur.end - tolerance) {
      cur.items.push(it);
      cur.end = Math.max(cur.end, end);
    } else {
      cur = { start, end, items: [it] };
      groups.push(cur);
    }
  }
  return groups;
}

function cell(item, box) {
  // Position the item inside its box with spacer cells, the 2003 way.
  const left = item.x - box.x;
  const top = item.y - box.y;
  const bg = '';
  let content = item.html;
  // Right-aligned or centred text keeps its own width, so it lines up where
  // it was instead of at the far edge of a wide row.
  const right = box.w - Math.max(0, left) - item.w;
  if (item.align !== 'left' && right > 3) {
    const l = Math.max(0, left);
    return (
      `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}">` +
      (top > 3 ? `<tr><td colspan="3" height="${top}">${spacer(1, top)}</td></tr>` : '') +
      `<tr>${l > 0 ? `<td width="${l}">${spacer(l, 1)}</td>` : ''}` +
      `<td width="${item.w}" align="${item.align}" valign="top">${content}</td>` +
      `<td width="${right}">${spacer(right, 1)}</td></tr></table>`
    );
  }
  if (left > 3 || top > 3) {
    const w = Math.max(1, box.w - Math.max(0, left));
    content =
      `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}">` +
      (top > 3 ? `<tr><td colspan="2" height="${top}">${spacer(1, top)}</td></tr>` : '') +
      `<tr>${left > 3 ? `<td width="${left}">${spacer(left, 1)}</td>` : ''}` +
      `<td width="${w}" align="${item.align}" valign="top"${bg}>${content}</td></tr></table>`;
    return content;
  }
  return `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}"><tr><td align="${item.align}" valign="top"${bg}>${content}</td></tr></table>`;
}

export class TableBuilder {
  constructor(forms, totalByForm) {
    this.forms = forms;
    this.totalByForm = totalByForm;
    this.opened = new Set();
    this.depth = 0;
  }

  // Wrap html in <form> for every form whose items all live in this subtree
  // but which no child subtree contains entirely.
  wrapForms(html, items, childGroups) {
    const counts = new Map();
    for (const it of items) for (const f of it.forms) counts.set(f, (counts.get(f) || 0) + 1);
    for (const [f, n] of counts) {
      if (this.opened.has(f) || n !== this.totalByForm.get(f)) continue;
      const inOneChild = childGroups?.some((g) => g.filter((it) => it.forms.includes(f)).length === n);
      if (inOneChild) continue;
      this.opened.add(f);
      const form = this.forms[f];
      const hidden = form.hidden
        .map((h) => `<input type="hidden" name="${escAttr(h.name)}" value="${escAttr(h.value)}">`)
        .join('');
      const enc = form.enctype ? ` enctype="${escAttr(form.enctype)}"` : '';
      html = `<form action="${escAttr(form.action)}" method="${form.method === 'post' ? 'post' : 'get'}"${enc}>${hidden}${html}</form>`;
    }
    return html;
  }

  build(items, box) {
    if (!items.length) return spacer(box.w, 1);
    this.depth++;
    try {
      const framed = this.frame(items, box);
      if (framed) return framed;
      if (items.length === 1) return this.wrapForms(cell(items[0], box), items, null);
      if (this.depth > 60) return this.stack(items, box);

      // 1. Horizontal bands (rows). Rendered pages often overlap by a few
      // pixels (rotated logos, tabs that touch), so allow a little overlap
      // before giving up and stacking.
      let set = items;
      for (;;) {
        for (const tol of [0, 3, 12]) {
          const rows = bands(set, 'y', tol);
          if (rows.length > 1) return this.rows(rows, set, box);
        }

        // 2. Columns.
        for (const tol of [0, 3, 12, 40]) {
          const cols = bands(set, 'x', tol);
          if (cols.length > 1) return this.cols(cols, set, box);
        }

        // 3. A background box that half-covers everything (a map frame
        // narrower than its tiles) blocks every cut: drop its colour and
        // try again rather than piling everything into one column.
        const panels = set.filter((i) => i.panel);
        if (!panels.length) break;
        const big = panels.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
        set = set.filter((i) => i !== big);
        if (set.length === 1) return this.wrapForms(cell(set[0], box), set, null);
        const framed = this.frame(set, box);
        if (framed) return framed;
      }

      // 4. Overlapping content we can't separate: stack it.
      return this.stack(set, box);
    } finally {
      this.depth--;
    }
  }

  // A coloured panel that contains everything else in this set becomes a
  // table cell with bgcolor, and its contents are laid out inside it.
  frame(items, box) {
    let best = null;
    for (const p of items) {
      if (!p.panel) continue;
      if (!items.every((i) => i === p || inside(i, p) || overhangs(i, p))) continue;
      if (!best || p.w * p.h > best.w * best.h) best = p;
    }
    if (!best) return null;
    const others = items.filter((i) => i !== best);
    const px = Math.max(best.x, box.x);
    const py = Math.max(best.y, box.y);
    const pw = Math.max(1, Math.min(best.x + best.w, box.x + box.w) - px);
    const ph = Math.max(1, best.y + best.h - py);
    const inner = others.length ? this.build(others, { x: px, y: py, w: pw, h: ph }) : spacer(pw, ph);
    const left = px - box.x;
    const top = py - box.y;
    let html = `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}">`;
    if (top >= 3) html += `<tr><td height="${top}" colspan="2">${spacer(1, top)}</td></tr>`;
    html += '<tr>';
    if (left >= 1) html += `<td width="${left}">${spacer(left, 1)}</td>`;
    // With content inside, let the cell grow to fit it, so a gap shrunk
    // inside the panel doesn't leave an empty coloured block at its bottom.
    const height = others.length ? '' : ` height="${ph}"`;
    html += `<td width="${pw}"${height} bgcolor="${best.bg}" valign="top">${inner}</td></tr></table>`;
    return this.wrapForms(html, others, [others]);
  }

  rows(groups, items, box) {
    let html = `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}">`;
    let prevEnd = box.y;
    for (const g of groups) {
      // A tall empty stretch is almost always content that was removed (ads,
      // embeds, lazy widgets), so it is shrunk to a normal gap.
      const gap = Math.min(g.start - prevEnd, MAX_GAP);
      if (gap >= 3) html += `<tr><td height="${gap}">${spacer(1, gap)}</td></tr>`;
      const sub = { x: box.x, y: g.start, w: box.w, h: g.end - g.start };
      html += `<tr><td valign="top" width="${box.w}">${this.build(g.items, sub)}</td></tr>`;
      prevEnd = Math.max(prevEnd, g.end);
    }
    html += '</table>';
    return this.wrapForms(html, items, groups.map((g) => g.items));
  }

  cols(groups, items, box) {
    let html = `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}"><tr>`;
    let prevEnd = box.x;
    const boxEnd = box.x + box.w;
    groups.forEach((g, i) => {
      const start = Math.max(g.start, prevEnd);
      const gap = start - prevEnd;
      if (gap >= 1) html += `<td width="${gap}">${spacer(gap, 1)}</td>`;
      // The last column runs to the edge of the box.
      const end = i === groups.length - 1 ? Math.max(g.end, boxEnd) : Math.max(g.end, start + 1);
      const w = Math.max(1, Math.min(end, boxEnd) - start);
      const sub = { x: start, y: box.y, w, h: box.h };
      html += `<td valign="top" width="${w}">${this.build(g.items, sub)}</td>`;
      prevEnd = start + w;
    });
    html += '</tr></table>';
    return this.wrapForms(html, items, groups.map((g) => g.items));
  }

  stack(items, box) {
    const sorted = items.filter((i) => !i.panel).sort((a, b) => a.y - b.y || a.x - b.x);
    let html = `<table border="0" cellpadding="0" cellspacing="0" width="${box.w}">`;
    for (const it of sorted) {
      const bg = it.bg ? ` bgcolor="${it.bg}"` : '';
      html += `<tr><td align="${it.align}" valign="top"${bg}>${it.html}</td></tr>`;
    }
    html += '</table>';
    return this.wrapForms(html, items, null);
  }
}

const textOf = (html) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&bull;/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

// Tables can't put text on top of a picture. Text that sits over an image
// (hero headlines, captions) becomes the image's mouse-over tooltip instead,
// and a link in that text is kept as a link on the image.
function mergeOverlays(items) {
  const isImage = (i) => !i.panel && /^(<[^>]+>)*<img/i.test(i.html.replace(/<font[^>]*>|<a [^>]*>|<b>|<i>/g, '')) &&
    textOf(i.html).length < 3 && i.w * i.h >= 4000;
  const images = items.filter(isImage);
  if (!images.length) return;
  const drop = new Set();
  const pushDown = [];
  for (const t of items) {
    if (t.panel || images.includes(t) || /<(input|select|textarea)/i.test(t.html)) continue;
    const text = textOf(t.html);
    if (!text) continue;
    for (const img of images) {
      if (img.w * img.h <= t.w * t.h) continue;
      const ox = Math.max(0, Math.min(t.x + t.w, img.x + img.w) - Math.max(t.x, img.x));
      const oy = Math.max(0, Math.min(t.y + t.h, img.y + img.h) - Math.max(t.y, img.y));
      const share = (ox * oy) / (t.w * t.h);
      if (share < 0.05) continue;
      // Text that only overlaps the edge of a picture (a headline card
      // tucked over the bottom of a photo) is moved to just below it.
      if (share < 0.85 && t.w >= 80 && ox >= 0.8 * t.w && t.y > img.y + img.h * 0.5) {
        pushDown.push({ t, img });
        break;
      }
      if (share < 0.6) continue;
      img.tips = img.tips || [];
      img.tips.push(text);
      const href = /<a href="([^"]+)"/.exec(t.html);
      if (href && !img.href) img.href = href[1];
      drop.add(t);
      break;
    }
  }
  for (const img of images) {
    if (!img.tips) continue;
    const tip = img.tips.join(' \u2014 ').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    img.html = img.html.replace(/<img /i, `<img title="${tip}" `).replace(/ alt=""/, ` alt="${tip}"`);
    if (img.href && !/<a /.test(img.html)) img.html = `<a href="${img.href}">${img.html}</a>`;
  }
  for (let i = items.length - 1; i >= 0; i--) if (drop.has(items[i])) items.splice(i, 1);
  // Bottom-most first; everything at or below the moved text moves with it,
  // and coloured boxes it sits in grow to match.
  pushDown.sort((a, b) => b.t.y - a.t.y);
  for (const { t, img } of pushDown) {
    const at = t.y;
    const delta = img.y + img.h - at;
    if (delta <= 0) continue;
    for (const i of items) {
      if (i === img) continue;
      if (i.y >= at) i.y += delta;
      else if (i.panel && i.y + i.h > at) i.h += delta;
    }
  }
}

// A tall coloured box with nothing in it is a placeholder for something
// that was removed (an ad slot, a video player): leave it out.
function dropEmptyPanels(items) {
  const content = items.filter((i) => !i.panel);
  for (let k = items.length - 1; k >= 0; k--) {
    const p = items[k];
    if (!p.panel || p.h < 40) continue;
    const used = content.some((i) => {
      const cx = i.x + i.w / 2, cy = i.y + i.h / 2;
      return cx >= p.x && cx <= p.x + p.w && cy >= p.y && cy <= p.y + p.h;
    });
    if (!used) items.splice(k, 1);
  }
}

// A logo that sticks out of the top and bottom of its header bar still
// belongs in that bar: its middle is inside and it isn't much taller.
function overhangs(i, p) {
  if (i.panel) return false;
  const cx = i.x + i.w / 2, cy = i.y + i.h / 2;
  return cx >= p.x && cx <= p.x + p.w && cy >= p.y && cy <= p.y + p.h &&
    i.x >= p.x - 2 && i.x + i.w <= p.x + p.w + 2 && i.h <= p.h * 2;
}

function inside(i, p) {
  const t = 2;
  return i.x >= p.x - t && i.y >= p.y - t && i.x + i.w <= p.x + p.w + t && i.y + i.h <= p.y + p.h + t;
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Text over the top or bottom edge of a big picture (Apple-style product
// sections: a headline on a plain background above the product photo).
// Returns the plain strip of each such picture; the server checks the
// screenshot to see whether the strip really is a single flat colour.
export function findBands(data) {
  const width = data.width || 1024;
  const items = data.items.filter((i) => i.x < width && i.x + i.w > 0 && i.y >= 0);
  const out = [];
  let extra = 0;
  for (const img of items) {
    if (img.h < 200 || textOf(img.html).length >= 3 || !/<img /i.test(img.html)) continue;
    const m = /src="RP-RASTER:([rb]\d+)"/.exec(img.html);
    if (!m && !/^(<[^>]+>)*<img/i.test(img.html.replace(/<font[^>]*>|<a [^>]*>/g, ''))) continue;
    const over = items.filter((t) => {
      if (t === img || !textOf(t.html)) return false;
      const ox = Math.max(0, Math.min(t.x + t.w, img.x + img.w) - Math.max(t.x, img.x));
      const oy = Math.max(0, Math.min(t.y + t.h, img.y + img.h) - Math.max(t.y, img.y));
      return ox * oy >= 0.6 * t.w * t.h;
    });
    if (!over.length) continue;
    const top = Math.min(...over.map((t) => t.y));
    const bot = Math.max(...over.map((t) => t.y + t.h));
    let side = null, cut = 0;
    if (bot - img.y <= img.h * 0.5) (side = 'top'), (cut = Math.min(img.y + img.h, bot + 12));
    else if (img.y + img.h - top <= img.h * 0.5) (side = 'bottom'), (cut = Math.max(img.y, top - 12));
    if (!side) continue;
    const test = side === 'top'
      ? { x: img.x, y: img.y, w: img.w, h: cut - img.y }
      : { x: img.x, y: cut, w: img.w, h: img.y + img.h - cut };
    const buttons = (data.panels || []).filter((p) =>
      p.w * p.h < 0.3 * img.w * img.h && p.x < test.x + test.w && p.x + p.w > test.x && p.y < test.y + test.h && p.y + p.h > test.y);
    const holes = [...over, ...buttons].map((r) => ({ x: r.x - 4, y: r.y - 4, w: r.w + 8, h: r.h + 8 }));
    let rid = m && m[1];
    if (!rid) {
      // A normal picture: take it from the screenshot too, so it can be
      // trimmed. If the strip isn't plain, the original is put back.
      rid = 'b' + extra++;
      img.origHtml = img.html;
      img.html = img.html.replace(/(<img [^>]*?)src="[^"]*"/i, `$1src="RP-RASTER:${rid}"`);
      data.rasters.push({ id: rid, jpeg: true, temp: true, x: img.x, y: img.y, w: img.w, h: img.h });
    }
    out.push({ rid, side, cut, imgY: img.y, imgH: img.h, test, holes });
  }
  return out;
}

// Trim a picture whose plain strip was confirmed, so the text that sat on
// it is shown as normal text next to the picture instead of a tooltip.
function trimBands(items, bands) {
  for (const b of bands || []) {
    const img = items.find((i) => i.html.includes(`RP-RASTER:${b.rid}"`));
    if (!img) continue;
    const d = b.side === 'top' ? b.cut - b.imgY : b.imgY + b.imgH - b.cut;
    if (b.side === 'top') img.y += d;
    img.h -= d;
    img.html = img.html.replace(/ height="\d+"/, ` height="${img.h}"`);
  }
}

export function buildPage(data, flatBands) {
  const width = data.width || 1024;
  // Clip to the page width and drop anything fully outside it.
  const all = [
    ...data.items.map((i) => ({ ...i, bg: null })),
    ...(data.panels || []).map((p) => ({ ...p, panel: true, forms: [], html: '' })),
  ];
  // A logo poking a few pixels above the top of the page still counts.
  const items = all
    .filter((i) => i.x < width && i.x + i.w > 0 && i.y >= -40)
    .map((i) => {
      const x = Math.max(0, i.x);
      const y = Math.max(0, i.y);
      return { ...i, x, y, w: Math.max(1, Math.min(i.x + i.w, width) - x), h: Math.max(1, i.y + i.h - y) };
    });
  trimBands(items, flatBands);
  mergeOverlays(items);
  dropEmptyPanels(items);
  const totalByForm = new Map();
  for (const it of items) for (const f of it.forms) totalByForm.set(f, (totalByForm.get(f) || 0) + 1);
  const builder = new TableBuilder(data.forms, totalByForm);
  const box = { x: 0, y: 0, w: width, h: data.height };
  const body = builder.build(items, box);
  const title = String(data.title || '').replace(/</g, '&lt;');
  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">
<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>${title}</title></head>
<body bgcolor="${data.bodyBg}" text="${data.textColor}" link="#0000ee" vlink="#551a8b" leftmargin="0" topmargin="0" marginwidth="0" marginheight="0">
${body}
</body></html>`;
}

export { bbox };
