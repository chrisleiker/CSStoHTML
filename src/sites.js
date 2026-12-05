// Per-site layout rules: choose how each site is converted.
//
//   SITE_LAYOUT="en.wikipedia.org=clean, example.com=raw, news.ycombinator.com=tables"
//
// Modes:
//   tables  rebuild the page as HTML 4 tables in headless Chromium (default)
//   clean   only clean up the original HTML: scripts and trackers removed
//   raw     leave the page alone apart from making every link go through
//           the proxy (https:// -> http://); scripts are kept
//
// A rule for "example.com" also covers "www.example.com" and every other
// subdomain. The most specific rule wins. Entries can be separated by commas,
// semicolons, spaces or new lines. Sites without a rule use LAYOUT.

export const MODES = ['tables', 'clean', 'raw'];

export function parseSiteRules(text) {
  const rules = [];
  const errors = [];
  for (const entry of String(text || '').split(/[\s,;]+/)) {
    if (!entry) continue;
    const m = /^([a-z0-9.*-]+)=([a-z]+)$/i.exec(entry);
    const domain = m && m[1].toLowerCase().replace(/^\*?\./, '').replace(/^www\./, '');
    const mode = m && m[2].toLowerCase();
    if (!m || !domain || !MODES.includes(mode)) {
      errors.push(entry);
      continue;
    }
    rules.push({ domain, mode });
  }
  // Longest domain first, so "news.example.com" beats "example.com".
  rules.sort((a, b) => b.domain.length - a.domain.length);
  return { rules, errors };
}

export function makeSiteLayout(defaultMode, rulesText) {
  const { rules, errors } = parseSiteRules(rulesText);
  const fallback = MODES.includes(defaultMode) ? defaultMode : 'tables';
  function modeFor(url) {
    let host;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return fallback;
    }
    for (const r of rules) {
      if (host === r.domain || host.endsWith('.' + r.domain)) return r.mode;
    }
    return fallback;
  }
  return { modeFor, rules, errors, fallback };
}
