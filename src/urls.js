// URL helpers: everything the old browser sees is plain http://.
// The proxy upgrades to https:// when it fetches upstream.

export function toClientUrl(raw, base) {
  if (raw == null) return raw;
  const s = String(raw).trim();
  if (!s) return s;
  if (/^(javascript|vbscript):/i.test(s)) return '#';
  if (/^(data|mailto|tel|about|blob|#)/i.test(s)) return s;
  let u;
  try {
    u = new URL(s, base);
  } catch {
    return s;
  }
  if (u.protocol === 'https:') u.protocol = 'http:';
  if (u.protocol === 'wss:' || u.protocol === 'ws:') return '#';
  return u.href;
}

// Pick one candidate from a srcset: the 1x image, or the widest one that is
// still at most 1024px wide (2003-era screens), or else the smallest.
export function bestFromSrcset(srcset) {
  if (!srcset) return null;
  const items = [];
  for (const part of srcset.split(/,(?=\s*\S)/)) {
    const [url, desc = '1x'] = part.trim().split(/\s+/);
    if (!url) continue;
    const n = parseFloat(desc) || 1;
    items.push({ url, w: desc.endsWith('w') ? n : null, x: desc.endsWith('x') ? n : null });
  }
  if (!items.length) return null;
  const widths = items.filter((i) => i.w != null).sort((a, b) => a.w - b.w);
  if (widths.length) {
    const fit = widths.filter((i) => i.w <= 1024);
    return (fit.length ? fit[fit.length - 1] : widths[0]).url;
  }
  const xs = items.filter((i) => i.x != null).sort((a, b) => a.x - b.x);
  return (xs[0] || items[0]).url;
}

export function rewriteCssUrls(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => `url(${q}${toClientUrl(u, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import ${q}${toClientUrl(u, base)}${q}`);
}
