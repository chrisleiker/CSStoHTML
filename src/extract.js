// Runs inside the rendered page (headless Chromium). Walks the DOM and
// returns every visible piece of content with its position on the page,
// already serialized as 2003-style inline HTML (<font>, <b>, <a>, <img>).
//
// Elements that Netscape 7 can't draw (inline SVG, canvas, CSS background
// images, WebP/AVIF images) are tagged with data-rp so the server can take
// a screenshot of them and serve a PNG instead.
export function extractPage(opts) {
  const MAX_RASTERS = opts.maxRasters;
  const items = [];
  const panels = [];
  const forms = [];
  const formIndex = new Map();
  let rasterCount = 0;
  const rasters = [];
  const sx = window.scrollX;
  const sy = window.scrollY;
  const vw = document.documentElement.clientWidth;

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'TITLE', 'DIALOG']);
  const INLINE = new Set(['inline', 'inline-block', 'inline-flex', 'inline-grid', 'inline-table', 'contents', 'ruby']);
  const OK_IMG = /\.(jpe?g|png|gif)(\?|#|$)/i;

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // getComputedStyle is the slowest call here, so remember each answer.
  const styleCache = new Map();
  const cs = (el) => {
    let st = styleCache.get(el);
    if (!st) styleCache.set(el, (st = getComputedStyle(el)));
    return st;
  };

  function rgbToHex(c) {
    const m = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)(?:[ ,/]+([\d.]+))?/.exec(c || '');
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) < 0.5) return null;
    return '#' + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, '0')).join('');
  }

  function bgOf(el) {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const h = rgbToHex(cs(e).backgroundColor);
      if (h) return h;
    }
    return null;
  }

  function hidden(el, s) {
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return true;
    if (parseFloat(s.opacity) < 0.05) return true;
    const r = el.getBoundingClientRect();
    if ((r.width <= 1 || r.height <= 1) && s.overflow === 'hidden') return true;
    if (s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)') return true;
    if (r.right + sx < 0 || r.bottom + sy < 0) return true;
    return false;
  }

  function fontSize(px) {
    const p = parseFloat(px);
    if (p <= 10) return 1;
    if (p <= 13.5) return 2;
    if (p <= 16.5) return 3;
    if (p <= 19.5) return 4;
    if (p <= 25) return 5;
    if (p <= 33) return 6;
    return 7;
  }

  function face(family) {
    const f = family.toLowerCase();
    if (/mono|courier|consol|menlo|code/.test(f)) return 'Courier New, Courier, monospace';
    if (/(^|[ ,"'])serif|times|georgia|garamond|linux libertine|merriweather/.test(f) && !/sans/.test(f.split(',')[0]))
      return 'Georgia, Times New Roman, Times, serif';
    return 'Arial, Helvetica, sans-serif';
  }

  function styleKey(s) {
    return {
      size: fontSize(s.fontSize),
      face: face(s.fontFamily),
      color: rgbToHex(s.color) || '#000000',
      bold: parseInt(s.fontWeight, 10) >= 600,
      italic: s.fontStyle === 'italic',
      under: (s.textDecorationLine || '').includes('underline'),
      strike: (s.textDecorationLine || '').includes('line-through'),
      upper: s.textTransform === 'uppercase',
      pre: /^pre/.test(s.whiteSpace),
    };
  }

  function wrapStyle(inner, st, parent) {
    let out = inner;
    if (st.strike && !parent.strike) out = `<s>${out}</s>`;
    if (st.under && !parent.under) out = `<u>${out}</u>`;
    if (st.italic && !parent.italic) out = `<i>${out}</i>`;
    if (st.bold && !parent.bold) out = `<b>${out}</b>`;
    const attrs = [];
    if (st.size !== parent.size) attrs.push(`size="${st.size}"`);
    if (st.face !== parent.face) attrs.push(`face="${st.face}"`);
    if (st.color !== parent.color) attrs.push(`color="${st.color}"`);
    if (attrs.length) out = `<font ${attrs.join(' ')}>${out}</font>`;
    return out;
  }

  function newRaster(el) {
    if (rasterCount >= MAX_RASTERS) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.width > 1100 || r.height > 2000) return null;
    const id = 'r' + rasterCount++;
    el.setAttribute('data-rp', id);
    // Photos and large pictures as JPEG, small icons as PNG.
    rasters.push({
      id,
      jpeg: r.width * r.height > 25000,
      x: Math.round(r.left + sx),
      y: Math.round(r.top + sy),
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
    return { id, w: Math.round(r.width), h: Math.round(r.height) };
  }

  function rasterImg(el, alt) {
    const ras = newRaster(el);
    if (!ras) return alt ? esc(alt) : '';
    return `<img src="RP-RASTER:${ras.id}" width="${ras.w}" height="${ras.h}" border="0" alt="${esc(alt || '')}">`;
  }

  function formOf(el) {
    const f = el.form || el.closest('form');
    if (!f) return null;
    if (!formIndex.has(f)) {
      const hiddenInputs = [...f.querySelectorAll('input[type=hidden]')]
        .filter((i) => i.name)
        .map((i) => ({ name: i.name, value: i.value }));
      formIndex.set(f, forms.length);
      forms.push({
        action: f.action || location.href,
        method: (f.getAttribute('method') || 'get').toLowerCase(),
        enctype: f.getAttribute('enctype') || '',
        hidden: hiddenInputs,
      });
    }
    return formIndex.get(f);
  }

  function control(el, ctx) {
    const tag = el.tagName;
    const r = el.getBoundingClientRect();
    const fi = formOf(el);
    if (fi !== null) ctx.forms.add(fi);
    const name = el.name ? ` name="${esc(el.name)}"` : '';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'hidden') return '';
      if (t === 'checkbox' || t === 'radio')
        return `<input type="${t}"${name} value="${esc(el.value)}"${el.checked ? ' checked' : ''}>`;
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image')
        return `<input type="submit"${name} value="${esc(el.value || el.alt || 'Submit')}">`;
      const size = Math.max(4, Math.round(r.width / 7.5));
      const val = el.value ? ` value="${esc(el.value)}"` : '';
      // No placeholder attribute in 2003: show the hint as a mouse-over tooltip.
      const hint = el.placeholder || el.getAttribute('aria-label') || el.title;
      const title = hint ? ` title="${esc(hint)}"` : '';
      const max = el.maxLength > 0 ? ` maxlength="${el.maxLength}"` : '';
      return `<input type="${t === 'password' ? 'password' : 'text'}"${name}${val}${title}${max} size="${size}">`;
    }
    if (tag === 'SELECT') {
      const opts = [...el.options]
        .map((o) => `<option value="${esc(o.value)}"${o.selected ? ' selected' : ''}>${esc(o.text)}</option>`)
        .join('');
      return `<select${name}>${opts}</select>`;
    }
    if (tag === 'TEXTAREA') {
      const cols = Math.max(10, Math.round(r.width / 7.5));
      const rows = Math.max(2, Math.round(r.height / 16));
      const hint = el.placeholder ? ` title="${esc(el.placeholder)}"` : '';
      return `<textarea${name}${hint} cols="${cols}" rows="${rows}">${esc(el.value)}</textarea>`;
    }
    if (tag === 'BUTTON') {
      const label = (el.innerText || el.getAttribute('aria-label') || el.title || '').trim().replace(/\s+/g, ' ');
      const t = (el.getAttribute('type') || 'submit').toLowerCase();
      if (fi !== null && t === 'submit') return `<input type="submit"${name} value="${esc(label || 'Submit')}">`;
      return null; // not a form button: serialize its contents as normal inline content
    }
    return '';
  }

  // Serialize an inline node (and its children) to legacy HTML.
  function inline(node, parentSt, ctx) {
    if (node.nodeType === 3) {
      let t = node.nodeValue;
      if (!parentSt.pre) t = t.replace(/[\s​]+/g, ' ');
      if (parentSt.upper) t = t.toUpperCase();
      if (t.trim()) ctx.hasText = true;
      t = esc(t);
      if (parentSt.pre) t = t.replace(/\n/g, '<br>').replace(/ {2}/g, ' &nbsp;');
      return t;
    }
    if (node.nodeType !== 1 || SKIP.has(node.tagName)) return '';
    const el = node;
    const s = cs(el);
    if (hidden(el, s)) return '';
    const tag = el.tagName;
    if (searchSwaps.has(el)) return searchBox(el, ctx);
    if (tag === 'BR') return '<br>';
    if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) {
      const c = control(el, ctx);
      if (c !== null) {
        ctx.hasText = true;
        return c;
      }
    }
    if (tag === 'IMG') {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return '';
      ctx.hasText = true;
      const src = el.currentSrc || el.src;
      // Re-encode images Netscape can't decode (WebP, AVIF, SVG) and images
      // much larger than they appear, at exactly their on-screen size.
      const oversized = el.naturalWidth > r.width * 1.5 + 8 || el.naturalHeight > r.height * 1.5 + 8;
      if (!src || !OK_IMG.test(src) || src.startsWith('data:') || oversized) {
        const out = rasterImg(el, el.alt);
        if (out.startsWith('<img')) return out;
      }
      return `<img src="${esc(src)}" width="${Math.round(r.width)}" height="${Math.round(r.height)}" border="0" alt="${esc(el.alt || '')}">`;
    }
    if (tag === 'svg' || tag === 'CANVAS' || tag === 'VIDEO' || tag === 'PICTURE') {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return '';
      ctx.hasText = true;
      const label = el.getAttribute('aria-label') || el.querySelector?.('title')?.textContent || '';
      if (tag === 'PICTURE') {
        const img = el.querySelector('img');
        return img ? inline(img, parentSt, ctx) : '';
      }
      return rasterImg(el, label);
    }

    const st = styleKey(s);
    let inner = '';
    // An inline element with a CSS background image and no text is an icon.
    const hasBgImg = s.backgroundImage && s.backgroundImage !== 'none' && !el.innerText.trim();
    if (hasBgImg) {
      ctx.hasText = true;
      inner = rasterImg(el, el.getAttribute('aria-label') || el.title || '');
    } else {
      for (const c of el.childNodes) inner += inline(c, st, ctx);
    }
    if (s.display === 'inline-block' || s.display === 'inline-flex') inner = inner.replace(/<br>/g, ' ');
    inner = wrapStyle(inner, st, parentSt);
    if (tag === 'A' && el.href) {
      // Keep the site's link colour: without this, Netscape paints every
      // link default blue, which can vanish on a dark background.
      if (st.color === parentSt.color) inner = `<font color="${st.color}">${inner}</font>`;
      inner = `<a href="${esc(el.href)}">${inner}</a>`;
    }
    if (tag === 'SUP') inner = `<sup>${inner}</sup>`;
    if (tag === 'SUB') inner = `<sub>${inner}</sub>`;
    if (tag === 'CODE' || tag === 'KBD' || tag === 'TT') inner = `<tt>${inner}</tt>`;
    return inner;
  }

  function isInline(node) {
    if (node.nodeType === 3) return true;
    if (node.nodeType !== 1 || SKIP.has(node.tagName)) return false;
    const s = cs(node);
    if (s.display === 'none') return true; // harmless, serializes to nothing
    if (s.position === 'absolute' || s.position === 'fixed') return false;
    if (node.tagName === 'BR') return true;
    if (!INLINE.has(s.display)) return false;
    // An inline element (often a whole-card <a>) wrapping block content is
    // laid out like a block: walk into it instead of flattening it.
    if ((s.display === 'inline' || s.display === 'contents') && containsBlock(node)) return false;
    return true;
  }

  const BLOCKISH = /^(block|flex|grid|list-item|table|flow-root)$/;
  const blockCache = new Map();
  function containsBlock(el) {
    if (blockCache.has(el)) return blockCache.get(el);
    let found = false;
    const all = el.getElementsByTagName('*');
    for (let i = 0; i < all.length && i < 120; i++) {
      if (BLOCKISH.test(cs(all[i]).display)) {
        found = true;
        break;
      }
    }
    blockCache.set(el, found);
    return found;
  }

  // Many sites collapse their search box into an icon on narrower screens
  // and open it with JavaScript. Put the real search box where the icon is.
  const searchSwaps = new Map();
  for (const f of document.forms) {
    const inp = [...f.elements].find(
      (e) =>
        e.tagName === 'INPUT' && e.name &&
        (e.type === 'search' || (e.type === 'text' && /^(q|query|search|s|keywords?|term)$/i.test(e.name)))
    );
    if (!inp) continue;
    const ir = inp.getBoundingClientRect();
    if (ir.width > 2 && ir.height > 2 && cs(inp).visibility !== 'hidden') continue;
    const toggle = [...document.querySelectorAll('a, button, [role=button], label')].find((el) => {
      if (el.closest('form') === f && !el.matches('a')) return false;
      const lbl = [el.getAttribute('aria-label'), el.title, el.textContent, el.getAttribute('href')].join(' ').toLowerCase();
      if (!/search/.test(lbl)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2 && r.top + sy < 400 && !searchSwaps.has(el);
    });
    if (toggle) searchSwaps.set(toggle, { form: f, input: inp });
  }
  function searchBox(el, ctx) {
    const { input } = searchSwaps.get(el);
    const fi = formOf(input);
    if (fi !== null) ctx.forms.add(fi);
    ctx.hasText = true;
    const hint = input.placeholder || input.getAttribute('aria-label') || 'Search';
    return `<input type="text" name="${esc(input.name)}" size="18" title="${esc(hint)}"> <input type="submit" value="Search">`;
  }

  function flushRun(run, blockEl, blockSt, href) {
    if (!run.length) return;
    const range = document.createRange();
    range.setStartBefore(run[0]);
    range.setEndAfter(run[run.length - 1]);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) return;
    const ctx = { hasText: false, forms: new Set() };
    let html = '';
    for (const n of run) html += inline(n, blockSt, ctx);
    if (!ctx.hasText) return;
    html = html.replace(/^(\s|&nbsp;)+|(\s|&nbsp;)+$/g, '');
    if (!html) return;
    if (href && !/<a /.test(html)) html = `<a href="${esc(href)}"><font color="${blockSt.color}">${html}</font></a>`;
    const x = Math.min(...rects.map((r) => r.left));
    const y = Math.min(...rects.map((r) => r.top));
    const x2 = Math.max(...rects.map((r) => r.right));
    const y2 = Math.max(...rects.map((r) => r.bottom));
    const s = cs(blockEl);
    let align = s.textAlign;
    align = align === 'center' ? 'center' : align === 'right' || align === 'end' ? 'right' : 'left';
    const st = blockSt;
    const attrs = [`size="${st.size}"`, `face="${st.face}"`];
    if (st.color !== '#000000') attrs.push(`color="${st.color}"`);
    let wrapped = html;
    if (st.italic) wrapped = `<i>${wrapped}</i>`;
    if (st.bold) wrapped = `<b>${wrapped}</b>`;
    if (st.under) wrapped = `<u>${wrapped}</u>`;
    if (blockEl.tagName === 'LI' && run[0] === blockEl.firstChild) {
      const list = blockEl.parentElement;
      if (list && list.tagName === 'OL') {
        const n = [...list.children].filter((c) => c.tagName === 'LI').indexOf(blockEl) + (list.start || 1);
        wrapped = `${n}. ` + wrapped;
      } else if (cs(blockEl).listStyleType !== 'none') wrapped = '&bull; ' + wrapped;
    }
    wrapped = `<font ${attrs.join(' ')}>${wrapped}</font>`;
    items.push({
      x: Math.round(x + sx),
      y: Math.round(y + sy),
      w: Math.max(1, Math.round(x2 - x)),
      h: Math.max(1, Math.round(y2 - y)),
      html: wrapped,
      align,
      bg: bgOf(blockEl),
      forms: [...ctx.forms],
      fixed: false,
    });
  }

  function walk(el, depth, href) {
    if (depth > 200 || SKIP.has(el.tagName)) return;
    if (el.tagName === 'A' && el.href) href = el.href;
    const s = cs(el);
    if (hidden(el, s)) return;
    if (searchSwaps.has(el)) {
      flushRun([el], el.parentElement || el, styleKey(cs(el.parentElement || el)), null);
      return;
    }
    // Fixed overlays (cookie banners, chat bubbles) are dropped, except a
    // bar pinned to the very top, which stays as a normal header.
    if (s.position === 'fixed') {
      const r = el.getBoundingClientRect();
      if (!(r.top <= 2 && r.height < 200 && r.width > vw * 0.5)) {
        dropped.push(el);
        return;
      }
    }
    const tag = el.tagName;
    // Coloured boxes (header bars, cards, sidebars) become table cells with bgcolor.
    const ownBg = rgbToHex(s.backgroundColor);
    if (ownBg && panels.length < 600 && el !== document.body) {
      const parentBg = bgOf(el.parentElement) || rgbToHex(cs(document.body).backgroundColor) || '#ffffff';
      const r = el.getBoundingClientRect();
      if (ownBg !== parentBg && r.width >= 16 && r.height >= 8)
        panels.push({ x: Math.round(r.left + sx), y: Math.round(r.top + sy), w: Math.round(r.width), h: Math.round(r.height), bg: ownBg });
    }
    // Replaced elements displayed as blocks become their own items.
    if (['IMG', 'svg', 'CANVAS', 'VIDEO', 'INPUT', 'SELECT', 'TEXTAREA', 'PICTURE'].includes(tag)) {
      flushRun([el], el.parentElement || el, styleKey(cs(el.parentElement || el)), href);
      return;
    }
    // A block with a background image and no text: a logo or banner.
    if (s.backgroundImage && s.backgroundImage.includes('url(') && !el.innerText.trim() && !el.querySelector('img,svg')) {
      const r = el.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4) {
        let html = rasterImg(el, el.getAttribute('aria-label') || el.title || '');
        if (html && href) html = `<a href="${esc(href)}">${html}</a>`;
        if (html)
          items.push({
            x: Math.round(r.left + sx), y: Math.round(r.top + sy), w: Math.round(r.width), h: Math.round(r.height),
            html, align: 'left', bg: null, forms: [], fixed: false,
          });
        return;
      }
    }
    const st = styleKey(s);
    let run = [];
    const kids = el.shadowRoot ? [...el.shadowRoot.childNodes, ...el.childNodes] : el.childNodes;
    for (const c of kids) {
      if (isInline(c)) {
        run.push(c);
      } else {
        flushRun(run, el, st, href);
        run = [];
        if (c.nodeType === 1) walk(c, depth + 1, href);
      }
    }
    flushRun(run, el, st, href);
  }

  const dropped = [];
  walk(document.body, 0, null);
  // Hide what was left out, so the image screenshots taken next don't
  // catch a piece of a cookie banner sitting on top of a picture.
  for (const el of [...dropped, ...document.querySelectorAll('dialog[open], [aria-modal="true"]')])
    el.style.setProperty('visibility', 'hidden', 'important');

  const body = cs(document.body);
  const html = cs(document.documentElement);
  return {
    items,
    panels,
    forms,
    rasters,
    width: vw,
    height: document.documentElement.scrollHeight,
    title: document.title,
    bodyBg: rgbToHex(body.backgroundColor) || rgbToHex(html.backgroundColor) || '#ffffff',
    textColor: rgbToHex(body.color) || '#000000',
  };
}
